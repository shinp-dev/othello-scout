namespace Scout.Processor;

public sealed record Replay(int[] Moves, bool Terminal, int? Result);

public static class Replayer
{
    public const int Pass = -1;
    public const int CanonicalFirst = 37; // F5
    public const int MaxMoves = 128;

    public static int ParseCoordinate(string value)
    {
        if (value == "-") return Pass;
        if (value.Length == 2)
        {
            int x = char.ToLowerInvariant(value[0]) - 'a';
            int y = value[1] - '1';
            if ((uint)x < 8 && (uint)y < 8) return x + 8 * y;
        }
        throw new InvalidGameException("着手の座標が不正です: " + value);
    }

    // The four color-preserving symmetries of the standard initial board.
    public static int Transform(int square, int symmetry)
    {
        if (square == Pass) return Pass;
        if ((uint)square >= 64) throw new ArgumentOutOfRangeException(nameof(square));
        int transpose = (square % 8) * 8 + square / 8;
        return symmetry switch
        {
            0 => square,
            1 => 63 - square,
            2 => transpose,
            3 => 63 - transpose,
            _ => throw new ArgumentOutOfRangeException(nameof(symmetry))
        };
    }

    public static Replay Normalize(IEnumerable<int> input)
    {
        Board board = Board.Initial;
        var moves = new List<int>(64);
        int inputCount = 0;
        foreach (int move in input)
        {
            if (++inputCount > MaxMoves) throw new InvalidGameException("着手数の上限を超えています");
            if (move == Pass)
            {
                if (!board.TryPass()) throw new InvalidGameException($"不正なパス（入力 {inputCount} 手目）");
                moves.Add(Pass);
                continue;
            }

            if ((uint)move >= 64) throw new InvalidGameException($"着手の範囲が不正です（入力 {inputCount} 手目）");
            if (!board.TryPlay(move))
            {
                if (!board.TryPass() || !board.TryPlay(move))
                    throw new InvalidGameException($"合法手として再現できません（入力 {inputCount} 手目）");
                moves.Add(Pass);
            }
            moves.Add(move);
        }
        if (moves.Count == 0) throw new ExcludedGameException("記録された着手がありません");
        if (moves.Count > MaxMoves) throw new InvalidGameException("パス補完後の着手数の上限を超えています");

        int symmetry = -1;
        for (int candidate = 0; candidate < 4; candidate++)
        {
            if (Transform(moves[0], candidate) != CanonicalFirst) continue;
            symmetry = candidate;
            break;
        }
        if (symmetry == -1) throw new InvalidGameException("標準初期局面の初手ではありません");
        for (int i = 0; i < moves.Count; i++) moves[i] = Transform(moves[i], symmetry);
        bool terminal = board.IsTerminal;
        return new Replay(moves.ToArray(), terminal, terminal ? board.Result : null);
    }
}

public sealed class InvalidGameException(string message) : Exception(message);
public sealed class ExcludedGameException(string message) : Exception(message);
