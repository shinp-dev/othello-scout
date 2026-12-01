using System.Numerics;

namespace Scout.Processor;

public struct Board
{
    private const ulong AFile = 0x0101010101010101;
    private const ulong HFile = 0x8080808080808080;

    public ulong Black { get; private set; }
    public ulong White { get; private set; }
    public bool BlackToMove { get; private set; }

    public static Board Initial => new()
    {
        Black = (1UL << 28) | (1UL << 35),
        White = (1UL << 27) | (1UL << 36),
        BlackToMove = true
    };

    private ulong Own => BlackToMove ? Black : White;
    private ulong Opponent => BlackToMove ? White : Black;

    private static ulong Shift(ulong bits, int direction) => direction switch
    {
        0 => (bits & ~HFile) << 1,
        1 => (bits & ~AFile) >> 1,
        2 => bits << 8,
        3 => bits >> 8,
        4 => (bits & ~HFile) << 9,
        5 => (bits & ~AFile) << 7,
        6 => (bits & ~HFile) >> 7,
        7 => (bits & ~AFile) >> 9,
        _ => throw new ArgumentOutOfRangeException(nameof(direction))
    };

    public ulong LegalMoves() => LegalMoves(Own, Opponent);
    public ulong OpponentLegalMoves() => LegalMoves(Opponent, Own);

    private static ulong LegalMoves(ulong own, ulong opponent)
    {
        ulong empty = ~(own | opponent);
        ulong legal = 0;
        for (int direction = 0; direction < 8; direction++)
        {
            ulong ray = Shift(own, direction) & opponent;
            if (ray == 0) continue;
            for (int length = 0; length < 5; length++)
                ray |= Shift(ray, direction) & opponent;
            legal |= Shift(ray, direction) & empty;
        }
        return legal;
    }

    public bool TryPlay(int square)
    {
        if ((uint)square >= 64) return false;
        ulong move = 1UL << square;
        if (((Black | White) & move) != 0) return false;

        ulong own = Own;
        ulong opponent = Opponent;
        ulong flips = 0;
        for (int direction = 0; direction < 8; direction++)
        {
            ulong current = Shift(move, direction);
            ulong ray = 0;
            while ((current & opponent) != 0)
            {
                ray |= current;
                current = Shift(current, direction);
            }
            if ((current & own) != 0) flips |= ray;
        }
        if (flips == 0) return false;

        if (BlackToMove)
        {
            Black |= move | flips;
            White &= ~flips;
        }
        else
        {
            White |= move | flips;
            Black &= ~flips;
        }
        BlackToMove = !BlackToMove;
        return true;
    }

    public bool TryPass()
    {
        if (LegalMoves() != 0 || OpponentLegalMoves() == 0) return false;
        BlackToMove = !BlackToMove;
        return true;
    }

    public bool IsTerminal => LegalMoves() == 0 && OpponentLegalMoves() == 0;
    public int Result => Math.Sign(BitOperations.PopCount(Black) - BitOperations.PopCount(White));
}
