using System.Diagnostics;
using System.Numerics;
using System.Text;
using System.Text.Json;
using Scout.Processor;

internal static class Tests
{
    private static readonly UTF8Encoding Utf8 = new(false);
    private static int passed;

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new Exception(message);
    }

    private static void Test(string name, Action action)
    {
        action();
        Console.WriteLine("PASS " + name);
        passed++;
    }

    private static void Throws<T>(Action action) where T : Exception
    {
        try { action(); }
        catch (T) { return; }
        throw new Exception("Expected " + typeof(T).Name);
    }

    private static (int[] Moves, int Result) ReferenceGame(int seed)
    {
        var random = new Random(seed);
        var cells = new int[64];
        cells[27] = cells[36] = -1;
        cells[28] = cells[35] = 1;
        int side = 1;
        var line = new List<int>();
        Board board = Board.Initial;
        while (true)
        {
            ulong legal = ReferenceLegal(cells, side);
            Check(board.LegalMoves() == legal && board.OpponentLegalMoves() == ReferenceLegal(cells, -side),
                "Legal moves differ from independent array reference, seed " + seed);
            if (legal == 0)
            {
                if (ReferenceLegal(cells, -side) == 0)
                {
                    Check(board.IsTerminal && !board.TryPass(), "Terminal board must not allow a pass");
                    break;
                }
                Check(board.TryPass(), "Reference pass not accepted");
                side = -side;
                line.Add(-1);
                continue;
            }
            int moveNumber = random.Next(BitOperations.PopCount(legal));
            for (int i = 0; i < moveNumber; i++) legal &= legal - 1;
            int move = BitOperations.TrailingZeroCount(legal);
            Check(board.TryPlay(move), "Reference legal move rejected");
            ulong flips = ReferenceFlips(cells, move, side);
            cells[move] = side;
            for (int i = 0; i < 64; i++) if (((flips >> i) & 1UL) != 0) cells[i] = side;
            ulong black = 0, white = 0;
            for (int i = 0; i < 64; i++)
            {
                if (cells[i] == 1) black |= 1UL << i;
                else if (cells[i] == -1) white |= 1UL << i;
            }
            Check(board.Black == black && board.White == white && board.BlackToMove == (side == -1),
                "Flipped stones differ from array reference");
            side = -side;
            line.Add(move);
        }
        int result = Math.Sign(cells.Sum());
        Check(board.Result == result, "Board result differs");
        return (line.ToArray(), result);
    }

    private static ulong ReferenceLegal(int[] cells, int side)
    {
        ulong mask = 0;
        for (int i = 0; i < 64; i++) if (ReferenceFlips(cells, i, side) != 0) mask |= 1UL << i;
        return mask;
    }

    private static ulong ReferenceFlips(int[] cells, int move, int side)
    {
        if (cells[move] != 0) return 0;
        ulong result = 0;
        for (int dx = -1; dx <= 1; dx++)
        for (int dy = -1; dy <= 1; dy++)
        {
            if (dx == 0 && dy == 0) continue;
            int x = move % 8 + dx, y = move / 8 + dy;
            ulong ray = 0;
            while ((uint)x < 8 && (uint)y < 8 && cells[x + y * 8] == -side)
            {
                ray |= 1UL << (x + y * 8);
                x += dx;
                y += dy;
            }
            if ((uint)x < 8 && (uint)y < 8 && cells[x + y * 8] == side) result |= ray;
        }
        return result;
    }

    private static string Coordinate(int square) => square < 0 ? "-" :
        string.Concat((char)('a' + square % 8), (char)('1' + square / 8));

    private static string Raw(string id, IEnumerable<int> moves, string target = "black", int mode = 5,
        bool finished = true, bool xot = false, double? br = 2100.25, string? status = "LOSE:TIMEUP")
    {
        var entries = moves.Select(m => (object)new { m = Coordinate(m), t = 300 }).ToList();
        if (status is not null) entries.Add(new { s = status, t = 900 });
        var raw = new
        {
            id, gtype = mode == 1 ? "reversi1" : "reversi", finished, xot,
            created = "2026-12-01T08:00:00.000Z",
            players = new[] { new { id = "Black", oldR = br, newR = (double?)2101.75 },
                new { id = "White", oldR = (double?)2000, newR = (double?)1998.5 } },
            position = new { moves = entries }
        };
        return JsonSerializer.Serialize(new { seq = 1, source = "quest", source_game_id = id, mode, player = target,
            raw_json = JsonSerializer.Serialize(raw) });
    }

    private static string[] OutputLines(ConversionResult result) =>
        Directory.GetFiles(result.Directory, "scout-processed-*.ndjson").Order()
            .SelectMany(File.ReadLines).ToArray();

    private static Game Decode(string line)
    {
        using var doc = JsonDocument.Parse(line);
        var row = doc.RootElement;
        Check(row.GetProperty("schema").GetInt32() == 1 && !row.TryGetProperty("key", out _), "Output schema");
        Check(row.GetProperty("moves").EnumerateArray().All(m => m.GetInt32() is >= -1 and <= 63), "Upload move format");
        return GameReader.Read(row);
    }

    private static void WithDirectory(Action<string> action)
    {
        string path = Path.Combine(Path.GetTempPath(), "scout-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        try { action(path); }
        finally { Directory.Delete(path, true); }
    }

    private static void BoardTest()
    {
        int passes = 0;
        for (int i = 0; i < 250; i++)
        {
            var (moves, result) = ReferenceGame(i);
            passes += moves.Count(m => m == -1);
            var expected = Replayer.Normalize(moves);
            Check(expected.Terminal && expected.Result == result && expected.Moves[0] == 37, "Canonical terminal replay");
            for (int direction = 0; direction < 4; direction++)
            {
                int[] rotated = moves.Select(m => Replayer.Transform(m, direction)).ToArray();
                Check(Replayer.Normalize(rotated).Moves.SequenceEqual(expected.Moves), "Symmetry must preserve whole path");
                Check(Replayer.Normalize(rotated.Where(m => m != -1)).Moves.SequenceEqual(expected.Moves),
                    "Implicit passes must reconstruct the same path");
            }
        }
        Check(passes > 0, "Test must exercise forced passes");
        Console.WriteLine($"  250 independent legal games, {passes} passes");
    }

    private static void ConversionTest()
    {
        WithDirectory(root =>
        {
            int[] path = [37, 43, 18];
            var rawA = Path.Combine(root, "raw-a.ndjson");
            var rawB = Path.Combine(root, "raw-b.ndjson");
            File.WriteAllLines(rawA, [
                Raw("same", path, "black"), Raw("other", path), Raw("conflict", [37]),
                Raw("unrated", [37], br:null), Raw("invalid", [0]),
                Raw("custom", path, xot:true), "{ broken"
            ], Utf8);
            File.WriteAllLines(rawB, [
                Raw("same", path.Select(m => Replayer.Transform(m, 1)), "white"),
                Raw("conflict", [37, 43]), Raw("unrated", [37]),
                Raw("mode1", [37], mode:1), Raw("incomplete", path, finished:false),
                Raw("invalid", [37], target:"white")
            ], Utf8);
            var result = Converter.Convert([rawB, rawA, rawA], root, maxOutputBytes: 400);
            var report = result.Report;
            Check(report.InputFiles == 2 && report.InputRows == 13 && report.ValidRows == 9, "Input counts");
            Check(report.OutputGames == 5 && report.DuplicateRows == 3 && report.ConflictingGames == 1 &&
                report.InvalidRows == 2 && report.ExcludedRows == 2, "Deduplication / exclusions");
            Check(report.OutputFiles > 1 && report.OneMinute == 1 && report.FiveMinute == 4, "Split / mode counts");
            string[] files = Directory.GetFiles(result.Directory, "scout-processed-*.ndjson");
            foreach (string file in files)
            {
                byte[] bytes = File.ReadAllBytes(file);
                Check(bytes.Length <= 400 && bytes[^1] == 10 && !bytes.AsSpan().StartsWith(new byte[] { 239, 187, 191 }),
                    "Upload size / newline / encoding");
            }
            string[] lines = OutputLines(result);
            Game[] games = lines.Select(Decode).ToArray();
            Check(games.Single(g => g.Id == "same").Moves.SequenceEqual(games.Single(g => g.Id == "other").Moves),
                "Two distinct matches with identical moves remain separate");
            Check(games.Single(g => g.Id == "unrated").Br == 2100.25, "Compatible optional rating is merged");
            Check(games.Single(g => g.Id == "mode1").Result == 1 && games.Single(g => g.Id == "mode1").ResultSource == "rating_delta_inferred",
                "Nonterminal outcome metadata");
            Check(games.All(g => g.Black == "black" && g.White == "white" && g.Moves[0] == 37),
                "Black and white are retained while paths rotate");
            Check(File.ReadAllLines(Path.Combine(result.Directory, "issues.log")).Length == 5, "Issue log counts");

            var reversed = Converter.Convert([rawA, rawB], root);
            Check(OutputLines(reversed).SequenceEqual(lines), "Output ordering must be deterministic");
            var incremental = Path.Combine(root, "new.ndjson");
            File.WriteAllLines(incremental, [Raw("same", path, "white"), Raw("new", path)], Utf8);
            var updated = Converter.Convert(files.Append(incremental), root);
            Check(updated.Report.OutputGames == 6 && updated.Report.DuplicateRows == 1 &&
                OutputLines(updated).Select(Decode).Count(g => g.Moves.SequenceEqual(path)) == 3,
                "Previous processed snapshot plus new raw exports");
        });
    }

    private static void InvalidTest()
    {
        Throws<InvalidGameException>(() => Replayer.Normalize([-1, 37]));
        Throws<InvalidGameException>(() => Replayer.Normalize([37, 37]));
        Throws<InvalidGameException>(() => Replayer.Normalize([64]));
        Throws<InvalidGameException>(() => Replayer.Normalize([37, -1]));
        Throws<ExcludedGameException>(() => Replayer.Normalize([]));
        var full = ReferenceGame(1).Moves;
        Throws<InvalidGameException>(() => Replayer.Normalize(full.Append(-1)));
        Check(!Replayer.Normalize([37]).Terminal, "Finished by time-up can have partial path");
        WithDirectory(root =>
        {
            string file = Path.Combine(root, "bad.ndjson");
            File.WriteAllLines(file, ["[]", "null", Raw("wrong", [37]).Replace("reversi", "reversi1"), Raw("unknown", [37], br:null)],
                Utf8);
            var result = Converter.Convert([file], root);
            Check(result.Report.OutputGames == 1 && result.Report.InvalidRows == 3, "Malformed records do not stop good data");
            var game = Decode(OutputLines(result).Single());
            Check(game.Result is null && game.ResultSource == "unknown", "No invented result for incomplete ratings");
            using var cancellation = new CancellationTokenSource();
            cancellation.Cancel();
            int before = Directory.GetDirectories(root).Length;
            Throws<OperationCanceledException>(() => Converter.Convert([file], root, cancellation:cancellation.Token));
            Check(Directory.GetDirectories(root).Length == before, "Cancellation must not publish or leave a staging folder");
        });
    }

    private static void Benchmark()
    {
        WithDirectory(root =>
        {
            int[] path = ReferenceGame(4).Moves;
            string file = Path.Combine(root, "large.ndjson");
            using (var writer = new StreamWriter(file, false, Utf8))
                for (int i = 0; i < 100000; i++) writer.WriteLine(Raw("game" + i, path, status:null));
            var timer = Stopwatch.StartNew();
            var result = Converter.Convert([file], root);
            Check(result.Report.OutputGames == 100000, "Benchmark lost games with identical moves");
            Console.WriteLine($"BENCHMARK 100000 games, {new FileInfo(file).Length / 1024.0 / 1024:F1} MiB raw, " +
                $"{timer.Elapsed.TotalSeconds:F2}s, {result.Report.OutputFiles} upload files");
        });
    }

    private static void DeltaBenchmark(int count)
    {
        var path=ReferenceGame(4).Moves;
        var timer=Stopwatch.StartNew();long bytes=0,peak=0,records=0;
        for(int from=0;from<count;from+=5000)
        {
            var batch=new Dictionary<GameKey,Game>();
            for(int n=from;n<Math.Min(from+5000,count);n++)
            {
                using var doc=JsonDocument.Parse(Raw("game"+n,path,status:null));
                var g=GameReader.Read(doc.RootElement);batch.Add(g.Key,g);
            }
            var delta=DeltaCodec.Split(batch.Values.Select(g=>DeltaCodec.Create(g.Key,g,null)));
            records+=batch.Count;bytes+=delta.Size;
            peak=Math.Max(peak,Process.GetCurrentProcess().WorkingSet64);
        }
        Check(records==count,"Delta benchmark lost distinct identities");
        Console.WriteLine($"DELTA BENCHMARK {count:N0} games; {timer.Elapsed.TotalSeconds:F2}s; {bytes/1048576.0:F1} MiB NDJSON; peak sampled working set {peak/1048576.0:F1} MiB");
    }
    private static void DeltaTest()
    {
        using var doc=JsonDocument.Parse(Raw("id",[37],br:null));
        var g=GameReader.Read(doc.RootElement);
        var a=DeltaCodec.Create(g.Key,g,null);
        var b=DeltaCodec.Create(g.Key,g with { Br=2345 },a.Hash);
        Check(a.Hash!=b.Hash && a.Hash==DeltaCodec.Sha(a.Record!) && b.PreviousHash==a.Hash,"Correction hash");
        Check(DeltaCodec.Create(g.Key,null,b.Hash).Record is null,"Conflict tombstone");
        var different=g with { Id="other" };
        var parts=DeltaCodec.Split([a,DeltaCodec.Create(different.Key,different,null)]);
        Check(parts.Parts.Count==1 && parts.Hash==DeltaCodec.Sha(new string('0',64)+":"+DeltaCodec.Sha(parts.Parts[0])),"File chain");
        Check(parts.Hash==DeltaCodec.Split([a,DeltaCodec.Create(different.Key,different,null)]).Hash,"Stateless deterministic output");
    }

    private static int Main(string[] args)
    {
        if(args.Contains("--delta-benchmark")){DeltaBenchmark(100000);DeltaBenchmark(1000000);return 0;}
        if (args.Contains("--benchmark")) { Benchmark(); return 0; }
        Test("bitboard vs reference / four symmetries / passes", BoardTest);
        Test("multi-file identity deduplication / conflict / split / cumulative snapshot", ConversionTest);
        Test("malformed records / terminal legality / cancellation", InvalidTest);
        Test("delta hashes / identity / deterministic restart", DeltaTest);
        Console.WriteLine($"{passed} test groups passed");
        return 0;
    }
}
