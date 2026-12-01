using Scout.Processor;

namespace Scout.Processor.Windows;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--convert")
        {
            if (args.Length < 3) return 2;
            try
            {
                var result = Converter.Convert(args.Skip(2), args[1]);
                Console.WriteLine(result.Directory);
                return result.Report.OutputGames > 0 ? 0 : 3;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e.Message);
                return 1;
            }
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm(args));
        return 0;
    }
}
