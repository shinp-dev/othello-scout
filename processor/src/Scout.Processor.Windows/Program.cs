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

        if (args.Length > 0 && args[0] == "--sync")
        {
            if (args.Length != 2 || string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("SCOUT_ADMIN_PASSWORD"))) return 2;
            try
            {
                using var sync = new ScoutSync(Environment.GetEnvironmentVariable("SCOUT_ADMIN_PASSWORD")!, CancellationToken.None);
                var result = sync.Run().GetAwaiter().GetResult();
                File.WriteAllText(args[1], System.Text.Json.JsonSerializer.Serialize(result, new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
                return 0;
            }
            catch (Exception e) { File.WriteAllText(args[1], "ERROR: " + e.Message); return 1; }
        }
        ApplicationConfiguration.Initialize();
        Application.Run(args.Length > 0 ? new MainForm(args) : new SyncForm());
        return 0;
    }
}
