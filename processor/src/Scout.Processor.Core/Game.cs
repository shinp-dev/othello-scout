using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Scout.Processor;

public readonly record struct GameKey(string Source, string Id);

public sealed record Game(
    int Schema, string Source, string Id, int Mode, string Date, string Black, string White,
    double? Br, double? Wr, double? BrAfter, double? WrAfter, int? Result, string ResultSource,
    string? FinalStatus, int[] Moves)
{
    [JsonIgnore]
    public GameKey Key => new(Source, Id);
}

public static class GameReader
{
    public const int SchemaVersion = 1;

    private static bool HasValue(JsonElement parent, string name) =>
        parent.TryGetProperty(name, out var value) && value.ValueKind != JsonValueKind.Null &&
        value.ValueKind != JsonValueKind.False &&
        !(value.ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(value.GetString())) &&
        !(value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out int number) && number == 0);

    private static string RequiredString(JsonElement parent, string field)
    {
        if (!parent.TryGetProperty(field, out var v) || v.ValueKind != JsonValueKind.String ||
            string.IsNullOrWhiteSpace(v.GetString()))
            throw new InvalidGameException(field + " がありません");
        return v.GetString()!;
    }

    private static string? OptionalString(JsonElement parent, string field)
    {
        if (!parent.TryGetProperty(field, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(v.GetString()) || v.GetString()!.Length > 128)
            throw new InvalidGameException(field + " の形式が不正です");
        return v.GetString();
    }

    private static double? Rating(JsonElement parent, string field)
    {
        if (!parent.TryGetProperty(field, out var v) || v.ValueKind == JsonValueKind.Null) return null;
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetDouble(out double rating) || !double.IsFinite(rating))
            throw new InvalidGameException(field + " のレートが不正です");
        return rating;
    }

    private static string Player(string id)
    {
        if (id.Length > 80 || id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '.' or ':' or '@' or '-')))
            throw new InvalidGameException("プレイヤーIDの形式が不正です");
        return id.ToLowerInvariant();
    }

    private static string Date(string value)
    {
        if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dt))
            throw new InvalidGameException("対局日時の形式が不正です");
        return dt.UtcDateTime.ToString("O", CultureInfo.InvariantCulture);
    }

    private static int Mode(JsonElement row)
    {
        if (!row.TryGetProperty("mode", out var v) || v.ValueKind != JsonValueKind.Number ||
            !v.TryGetInt32(out int mode) || mode is not (1 or 5))
            throw new InvalidGameException("持ち時間は1分・5分のみ対応しています");
        return mode;
    }

    private static string Id(string id)
    {
        if (id.Length is < 1 or > 100 || id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '-')))
            throw new InvalidGameException("棋譜IDの形式が不正です");
        return id;
    }

    private static (int? Result, string Source) Result(Replay replay, double? br, double? wr, double? brAfter, double? wrAfter)
    {
        if (replay.Terminal) return (replay.Result, "board");
        if (br is double b && wr is double w && brAfter is double ba && wrAfter is double wa)
        {
            if (ba > b && wa < w) return (1, "rating_delta_inferred");
            if (ba < b && wa > w) return (-1, "rating_delta_inferred");
        }
        return (null, "unknown");
    }

    private static Game Build(string id, int mode, string date, string black, string white,
        double? br, double? wr, double? brAfter, double? wrAfter, string? status, Replay replay)
    {
        if (black == white) throw new InvalidGameException("黒白が同じプレイヤーIDです");
        var result = Result(replay, br, wr, brAfter, wrAfter);
        return new Game(SchemaVersion, "quest", id, mode, date, black, white, br, wr, brAfter, wrAfter,
            result.Result, result.Source, status, replay.Moves);
    }

    public static Game Read(JsonElement row)
    {
        if (row.ValueKind != JsonValueKind.Object) throw new InvalidGameException("JSONオブジェクトが必要です");
        if (RequiredString(row, "source") != "quest")
            throw new ExcludedGameException("未対応の取得元です");
        int mode = Mode(row);
        if (row.TryGetProperty("raw_json", out var raw))
        {
            string id = Id(RequiredString(row, "source_game_id"));
            if (raw.ValueKind != JsonValueKind.String) throw new InvalidGameException("raw_json は文字列が必要です");
            using var source = JsonDocument.Parse(raw.GetString()!);
            return ReadQuest(source.RootElement, id, mode);
        }
        return ReadProcessed(row, mode);
    }

    private static Game ReadQuest(JsonElement raw, string id, int mode)
    {
        if (raw.ValueKind != JsonValueKind.Object || RequiredString(raw, "id") != id)
            throw new InvalidGameException("元の棋譜IDと一致しません");
        if (RequiredString(raw, "gtype") != (mode == 1 ? "reversi1" : "reversi"))
            throw new InvalidGameException("元の持ち時間と一致しません");
        if (!raw.TryGetProperty("finished", out var finished) || finished.ValueKind != JsonValueKind.True)
            throw new ExcludedGameException("終了済み棋譜ではありません");
        if (!raw.TryGetProperty("position", out var position) || position.ValueKind != JsonValueKind.Object)
            throw new InvalidGameException("position がありません");
        if (HasValue(position, "startPos") || HasValue(raw, "xot") || HasValue(position, "xot"))
            throw new ExcludedGameException("標準初期局面以外（XOT・指定初期局面）です");
        if (!raw.TryGetProperty("players", out var players) || players.ValueKind != JsonValueKind.Array ||
            players.GetArrayLength() != 2 || players[0].ValueKind != JsonValueKind.Object || players[1].ValueKind != JsonValueKind.Object)
            throw new InvalidGameException("黒白2名の対局情報が必要です");
        if (!position.TryGetProperty("moves", out var entries) || entries.ValueKind != JsonValueKind.Array ||
            entries.GetArrayLength() > Replayer.MaxMoves + 1)
            throw new InvalidGameException("着手一覧が不正です");

        var moves = new List<int>(64);
        string? status = null;
        foreach (var entry in entries.EnumerateArray())
        {
            if (entry.ValueKind != JsonValueKind.Object || status is not null)
                throw new InvalidGameException("終局情報または着手の形式が不正です");
            status = OptionalString(entry, "s");
            if (entry.TryGetProperty("m", out var move))
            {
                if (move.ValueKind != JsonValueKind.String) throw new InvalidGameException("着手の形式が不正です");
                moves.Add(Replayer.ParseCoordinate(move.GetString()!));
            }
            else if (status is null)
            {
                throw new InvalidGameException("着手も終局情報もない項目があります");
            }
        }
        var replay = Replayer.Normalize(moves);
        return Build(id, mode, Date(RequiredString(raw, "created")), Player(RequiredString(players[0], "id")),
            Player(RequiredString(players[1], "id")), Rating(players[0], "oldR"), Rating(players[1], "oldR"),
            Rating(players[0], "newR"), Rating(players[1], "newR"), status, replay);
    }

    private static Game ReadProcessed(JsonElement row, int mode)
    {
        if (!row.TryGetProperty("schema", out var schema) || schema.ValueKind != JsonValueKind.Number ||
            !schema.TryGetInt32(out int version) || version != SchemaVersion)
            throw new InvalidGameException("Scout Processor の整理済みデータ（schema=1）ではありません");
        if (!row.TryGetProperty("moves", out var moves) || moves.ValueKind != JsonValueKind.Array ||
            moves.GetArrayLength() > Replayer.MaxMoves)
            throw new InvalidGameException("整理済みの着手一覧が不正です");
        var squares = new List<int>(moves.GetArrayLength());
        foreach (var move in moves.EnumerateArray())
        {
            if (move.ValueKind != JsonValueKind.Number || !move.TryGetInt32(out int square))
                throw new InvalidGameException("整理済み着手が整数ではありません");
            squares.Add(square);
        }
        return Build(Id(RequiredString(row, "id")), mode, Date(RequiredString(row, "date")),
            Player(RequiredString(row, "black")), Player(RequiredString(row, "white")), Rating(row, "br"),
            Rating(row, "wr"), Rating(row, "br_after"), Rating(row, "wr_after"), OptionalString(row, "final_status"),
            Replayer.Normalize(squares));
    }

    public static bool TryMerge(Game a, Game b, out Game merged)
    {
        merged = a;
        if (a.Key != b.Key || a.Mode != b.Mode || a.Date != b.Date || a.Black != b.Black || a.White != b.White ||
            !a.Moves.AsSpan().SequenceEqual(b.Moves) || !Compatible(a.Br, b.Br) || !Compatible(a.Wr, b.Wr) ||
            !Compatible(a.BrAfter, b.BrAfter) || !Compatible(a.WrAfter, b.WrAfter) ||
            (a.FinalStatus is not null && b.FinalStatus is not null && a.FinalStatus != b.FinalStatus))
            return false;

        double? br = a.Br ?? b.Br, wr = a.Wr ?? b.Wr, ba = a.BrAfter ?? b.BrAfter, wa = a.WrAfter ?? b.WrAfter;
        var replay = new Replay(a.Moves, a.ResultSource == "board", a.ResultSource == "board" ? a.Result : null);
        var result = Result(replay, br, wr, ba, wa);
        merged = a with { Br = br, Wr = wr, BrAfter = ba, WrAfter = wa, FinalStatus = a.FinalStatus ?? b.FinalStatus,
            Result = result.Result, ResultSource = result.Source };
        return true;
    }

    private static bool Compatible(double? a, double? b) => !a.HasValue || !b.HasValue || a.Value == b.Value;
}
