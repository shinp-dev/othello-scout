using System.Buffers;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Scout.Processor;

public sealed record ProgressInfo(string Stage, int Percent, long Rows, int Games);
public sealed record ConversionReport(int InputFiles, long InputRows, long ValidRows, long DuplicateRows,
    long InvalidRows, long ExcludedRows, int ConflictingGames, int OutputGames, int OneMinute, int FiveMinute,
    int OutputFiles, long ElapsedMilliseconds);
public sealed record ConversionResult(string Directory, ConversionReport Report);

public static class Converter
{
    public const int UploadLimit = 32 * 1024 * 1024;
    public const int PartLimit = 64 * 1024;
    private const int MaxInputLineLength = 256 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };

    private sealed record Origin(string File, long Line);
    private sealed record Candidate(Game Game, Origin Origin);
    private sealed record Issue(string Kind, string File, long Line, string? Source, string? Id,
        string Reason, string? FirstFile = null, long? FirstLine = null);

    public static ConversionResult Convert(IEnumerable<string> input, string outputDirectory,
        IProgress<ProgressInfo>? progress = null, CancellationToken cancellation = default, int maxOutputBytes = UploadLimit)
    {
        if (maxOutputBytes <= 0 || maxOutputBytes > UploadLimit) throw new ArgumentOutOfRangeException(nameof(maxOutputBytes));
        string[] files = input.Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase).ToArray();
        if (files.Length == 0) throw new ArgumentException("入力ファイルを選択してください", nameof(input));
        string root = Path.GetFullPath(outputDirectory);
        if (!Directory.Exists(root)) throw new DirectoryNotFoundException(root);
        long bytesTotal = files.Sum(file => new FileInfo(file).Length);

        string suffix = Guid.NewGuid().ToString("N")[..12];
        string staging = Path.Combine(root, ".scout-tmp-" + suffix);
        string destination = Path.Combine(root, "Scout-processed-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + suffix);
        Directory.CreateDirectory(staging);
        var timer = Stopwatch.StartNew();
        var games = new Dictionary<GameKey, Candidate>();
        var conflicts = new HashSet<GameKey>();
        long rows = 0, valid = 0, duplicates = 0, invalid = 0, excluded = 0, bytesRead = 0;
        long reportedAt = -1000;
        bool complete = false;

        try
        {
            using (var issues = new StreamWriter(Path.Combine(staging, "issues.log"), false, Utf8, 65536))
            {
                void AddIssue(Issue issue) => issues.WriteLine(JsonSerializer.Serialize(issue, JsonOptions));

                foreach (string file in files)
                {
                    cancellation.ThrowIfCancellationRequested();
                    using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.SequentialScan);
                    using var reader = new StreamReader(stream, Utf8, false, 65536);
                    string? line;
                    long lineNumber = 0;
                    while ((line = reader.ReadLine()) is not null)
                    {
                        cancellation.ThrowIfCancellationRequested();
                        lineNumber++;
                        // Accept an optional UTF-8 BOM on the first line; other encodings remain invalid.
                        if (lineNumber == 1) line = line.TrimStart('\uFEFF');
                        if (string.IsNullOrWhiteSpace(line)) continue;
                        rows++;
                        Game? game = null;
                        string? source = null, id = null;
                        try
                        {
                            if (line.Length > MaxInputLineLength) throw new InvalidGameException("入力の1行が大きすぎます");
                            using var row = JsonDocument.Parse(line);
                            source = ReadIdentity(row.RootElement, "source");
                            id = ReadIdentity(row.RootElement, "source_game_id") ?? ReadIdentity(row.RootElement, "id");
                            game = GameReader.Read(row.RootElement);
                        }
                        catch (ExcludedGameException e)
                        {
                            excluded++;
                            AddIssue(new Issue("excluded", file, lineNumber, source, id, e.Message));
                        }
                        catch (Exception e) when (e is InvalidGameException or JsonException)
                        {
                            invalid++;
                            AddIssue(new Issue("invalid", file, lineNumber, source, id, e.Message));
                        }

                        if (game is not null)
                        {
                            valid++;
                            var key = game.Key;
                            if (conflicts.Contains(key)) duplicates++;
                            else if (games.TryGetValue(key, out var previous))
                            {
                                duplicates++;
                                if (GameReader.TryMerge(previous.Game, game, out var merged))
                                    games[key] = previous with { Game = merged };
                                else
                                {
                                    conflicts.Add(key);
                                    games.Remove(key);
                                    AddIssue(new Issue("conflict", file, lineNumber, key.Source, key.Id,
                                        "同じ対局IDに矛盾する記録があるため、この対局を全件除外しました",
                                        previous.Origin.File, previous.Origin.Line));
                                }
                            }
                            else games.Add(key, new Candidate(game, new Origin(file, lineNumber)));
                        }

                        if (timer.ElapsedMilliseconds - reportedAt >= 200)
                        {
                            reportedAt = timer.ElapsedMilliseconds;
                            int percent = bytesTotal == 0 ? 80 : (int)(80.0 * (bytesRead + stream.Position) / bytesTotal);
                            progress?.Report(new ProgressInfo("読み込みと検証", Math.Clamp(percent, 0, 80), rows, games.Count));
                        }
                    }
                    bytesRead += stream.Length;
                }
            }

            cancellation.ThrowIfCancellationRequested();
            var ordered = games.Values.Select(c => c.Game).OrderBy(g => g.Source, StringComparer.Ordinal)
                .ThenBy(g => g.Id, StringComparer.Ordinal).ToArray();
            int part = 0, oneMinute = 0, fiveMinute = 0, written = 0;
            long currentSize = 0;
            FileStream? output = null;
            var buffer = new ArrayBufferWriter<byte>(1024);
            try
            {
                foreach (var game in ordered)
                {
                    cancellation.ThrowIfCancellationRequested();
                    buffer.Clear();
                    using (var writer = new Utf8JsonWriter(buffer))
                    {
                        JsonSerializer.Serialize(writer, game, JsonOptions);
                    }
                    int size = buffer.WrittenCount + 1;
                    if (size > PartLimit || size > maxOutputBytes)
                        throw new InvalidDataException("整理済みの1行がアップロード上限を超えています");
                    if (output is null || currentSize + size > maxOutputBytes)
                    {
                        output?.Dispose();
                        output = new FileStream(Path.Combine(staging, $"scout-processed-{++part:D4}.ndjson"),
                            FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536);
                        currentSize = 0;
                    }
                    output.Write(buffer.WrittenSpan);
                    output.WriteByte(10);
                    currentSize += size;
                    if (game.Mode == 1) oneMinute++; else fiveMinute++;
                    written++;
                    if (timer.ElapsedMilliseconds - reportedAt >= 200)
                    {
                        reportedAt = timer.ElapsedMilliseconds;
                        progress?.Report(new ProgressInfo("アップロード用データを保存", 80 + (int)(20.0 * written / ordered.Length), rows, written));
                    }
                }
            }
            finally { output?.Dispose(); }

            cancellation.ThrowIfCancellationRequested();
            var report = new ConversionReport(files.Length, rows, valid, duplicates, invalid, excluded,
                conflicts.Count, ordered.Length, oneMinute, fiveMinute, part, timer.ElapsedMilliseconds);
            File.WriteAllText(Path.Combine(staging, "report.json"), JsonSerializer.Serialize(report,
                new JsonSerializerOptions(JsonOptions) { WriteIndented = true }) + "\n", Utf8);
            // Both paths are unique children of the output directory; publish the whole set at once.
            Directory.Move(staging, destination);
            complete = true;
            progress?.Report(new ProgressInfo("完了", 100, rows, ordered.Length));
            return new ConversionResult(destination, report);
        }
        finally
        {
            if (!complete && Directory.Exists(staging)) Directory.Delete(staging, true);
        }
    }

    private static string? ReadIdentity(JsonElement element, string name)
    {
        if (element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(name, out var value) ||
            value.ValueKind != JsonValueKind.String) return null;
        string? identity = value.GetString();
        return identity?.Length > 128 ? identity[..128] : identity;
    }
}
