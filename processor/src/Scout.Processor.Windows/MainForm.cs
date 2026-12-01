using System.Diagnostics;
using Scout.Processor;

namespace Scout.Processor.Windows;

internal sealed class MainForm : Form
{
    private static readonly Color Accent = Color.FromArgb(24, 106, 74);
    private static readonly Color Ink = Color.FromArgb(29, 45, 39);
    private static readonly Color Surface = Color.FromArgb(246, 249, 246);

    private readonly ListBox inputFiles = new() { Dock = DockStyle.Fill, HorizontalScrollbar = true,
        SelectionMode = SelectionMode.MultiExtended, IntegralHeight = false, AllowDrop = true };
    private readonly TextBox outputPath = new() { Dock = DockStyle.Fill };
    private readonly TextBox summary = new() { Dock = DockStyle.Fill, Multiline = true, ReadOnly = true,
        ScrollBars = ScrollBars.Vertical, TabStop = false };
    private readonly Label inputCount = new() { AutoSize = true, Text = "0 ファイル", ForeColor = Accent };
    private readonly Label progressText = new() { AutoSize = true, Text = "入力ファイルを追加してください。" };
    private readonly ProgressBar progressBar = new() { Dock = DockStyle.Fill, Maximum = 100 };
    private readonly Button addFiles = Button("ファイルを追加");
    private readonly Button addFolder = Button("フォルダーを追加");
    private readonly Button remove = Button("選択を削除");
    private readonly Button clear = Button("すべて解除");
    private readonly Button browse = Button("保存先を選択");
    private readonly Button start = Button("変換を開始");
    private readonly Button cancel = Button("中止");
    private readonly Button open = Button("出力フォルダーを開く");
    private readonly HashSet<string> paths = new(StringComparer.OrdinalIgnoreCase);
    private CancellationTokenSource? operation;
    private string? resultDirectory;
    private bool closeAfterCancel;

    public MainForm(IEnumerable<string> initialFiles)
    {
        Text = "Othello Scout 棋譜整理ツール";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(900, 670);
        MinimumSize = new Size(760, 580);
        Font = new Font("Yu Gothic UI", 10F);
        ForeColor = Ink;
        BackColor = Surface;
        AutoScaleMode = AutoScaleMode.Dpi;
        outputPath.Text = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        start.BackColor = Accent;
        start.ForeColor = Color.White;
        start.FlatStyle = FlatStyle.Flat;
        start.FlatAppearance.BorderSize = 0;
        start.MinimumSize = new Size(142, 36);
        summary.BackColor = Color.White;
        summary.Text = "重複は取得元と棋譜IDで判定します。初手F5に統一し、同じ着手列でも別対局はすべて保存します。";

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill, Padding = new Padding(22), ColumnCount = 1, RowCount = 11
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        float[] fixedRows = [38, 42, 30, 43, 0, 33, 42, 42, 28, 24, 0];
        for (int i = 0; i < fixedRows.Length; i++)
            layout.RowStyles.Add(fixedRows[i] == 0 ? new RowStyle(SizeType.Percent, i == 4 ? 62 : 38)
                : new RowStyle(SizeType.Absolute, fixedRows[i]));

        layout.Controls.Add(new Label
        {
            Text = "棋譜整理", Font = new Font(Font.FontFamily, 19, FontStyle.Bold),
            AutoSize = true, Margin = new Padding(0)
        }, 0, 0);
        layout.Controls.Add(new Label
        {
            Text = "管理サイトから保存した生棋譜を、重複除去・盤面統一したアップロード用の棋譜に変換します。",
            Dock = DockStyle.Fill, AutoEllipsis = true, ForeColor = Color.FromArgb(67, 85, 76), Margin = new Padding(0)
        }, 0, 1);
        layout.Controls.Add(Strip(new Label { Text = "入力ファイル（生棋譜・過去の整理済み棋譜）", AutoSize = true,
            Font = new Font(Font, FontStyle.Bold) }, inputCount), 0, 2);
        layout.Controls.Add(Strip(addFiles, addFolder, remove, clear), 0, 3);
        layout.Controls.Add(inputFiles, 0, 4);
        layout.Controls.Add(new Label { Text = "出力先フォルダー", AutoSize = true, Font = new Font(Font, FontStyle.Bold),
            Margin = new Padding(0, 10, 0, 0) }, 0, 5);
        var destination = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, Margin = new Padding(0) };
        destination.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        destination.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        outputPath.Margin = new Padding(0, 7, 8, 0);
        destination.Controls.Add(outputPath, 0, 0);
        destination.Controls.Add(browse, 1, 0);
        layout.Controls.Add(destination, 0, 6);
        layout.Controls.Add(Strip(start, cancel, open), 0, 7);
        layout.Controls.Add(progressText, 0, 8);
        layout.Controls.Add(progressBar, 0, 9);
        layout.Controls.Add(summary, 0, 10);
        Controls.Add(layout);

        addFiles.Click += (_, _) => SelectFiles();
        addFolder.Click += (_, _) => SelectFolder();
        remove.Click += (_, _) => RemoveSelected();
        clear.Click += (_, _) => { inputFiles.Items.Clear(); paths.Clear(); UpdateControls(); };
        browse.Click += (_, _) => ChooseOutput();
        outputPath.TextChanged += (_, _) => UpdateControls();
        start.Click += async (_, _) => await RunConversion();
        cancel.Click += (_, _) => operation?.Cancel();
        open.Click += (_, _) => OpenOutput();
        inputFiles.SelectedIndexChanged += (_, _) => UpdateControls();
        inputFiles.DragEnter += (_, e) =>
        {
            e.Effect = operation is null && e.Data?.GetDataPresent(DataFormats.FileDrop) == true
                ? DragDropEffects.Copy : DragDropEffects.None;
        };
        inputFiles.DragDrop += (_, e) =>
        {
            if (e.Data?.GetData(DataFormats.FileDrop) is string[] items && operation is null) AddPaths(items);
        };
        FormClosing += (_, e) =>
        {
            if (operation is null) return;
            e.Cancel = true;
            closeAfterCancel = true;
            operation.Cancel();
        };

        AddPaths(initialFiles);
        UpdateControls();
    }

    private static Button Button(string text) => new()
    {
        Text = text, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
        MinimumSize = new Size(0, 34), Padding = new Padding(8, 3, 8, 3),
        Margin = new Padding(0, 0, 8, 0)
    };

    private static FlowLayoutPanel Strip(params Control[] controls)
    {
        var panel = new FlowLayoutPanel { Dock = DockStyle.Fill, WrapContents = false, Margin = new Padding(0) };
        panel.Controls.AddRange(controls);
        return panel;
    }

    private void SelectFiles()
    {
        using var dialog = new OpenFileDialog
        {
            Multiselect = true, CheckFileExists = true,
            Filter = "棋譜 NDJSON / JSONL (*.ndjson;*.jsonl)|*.ndjson;*.jsonl",
            Title = "管理サイトから出力した棋譜ファイルを選択"
        };
        if (dialog.ShowDialog(this) == DialogResult.OK) AddPaths(dialog.FileNames);
    }

    private void SelectFolder()
    {
        using var dialog = new FolderBrowserDialog { Description = "棋譜ファイルのあるフォルダーを選択", UseDescriptionForTitle = true };
        if (dialog.ShowDialog(this) == DialogResult.OK) AddPaths([dialog.SelectedPath]);
    }

    private void AddPaths(IEnumerable<string> items)
    {
        try
        {
            foreach (string item in items)
            {
                if (Directory.Exists(item))
                {
                    foreach (string file in Directory.EnumerateFiles(item)) AddFile(file);
                }
                else AddFile(item);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            ShowError("入力ファイルを追加できません", e.Message);
        }
        UpdateControls();
    }

    private void AddFile(string path)
    {
        string full = Path.GetFullPath(path);
        string ext = Path.GetExtension(full);
        if (!File.Exists(full) || !(ext.Equals(".ndjson", StringComparison.OrdinalIgnoreCase) ||
            ext.Equals(".jsonl", StringComparison.OrdinalIgnoreCase)) || !paths.Add(full)) return;
        inputFiles.Items.Add(full);
    }

    private void RemoveSelected()
    {
        foreach (string file in inputFiles.SelectedItems.Cast<string>().ToArray())
        {
            paths.Remove(file);
            inputFiles.Items.Remove(file);
        }
        UpdateControls();
    }

    private void ChooseOutput()
    {
        using var dialog = new FolderBrowserDialog { Description = "整理済みファイルの保存先", UseDescriptionForTitle = true,
            SelectedPath = outputPath.Text };
        if (dialog.ShowDialog(this) == DialogResult.OK) outputPath.Text = dialog.SelectedPath;
        UpdateControls();
    }

    private void UpdateControls()
    {
        bool idle = operation is null;
        addFiles.Enabled = addFolder.Enabled = browse.Enabled = inputFiles.Enabled = outputPath.Enabled = idle;
        remove.Enabled = idle && inputFiles.SelectedItems.Count > 0;
        clear.Enabled = idle && paths.Count > 0;
        start.Enabled = idle && paths.Count > 0 && Directory.Exists(outputPath.Text);
        cancel.Enabled = !idle;
        open.Enabled = idle && resultDirectory is not null;
        inputCount.Text = $"{paths.Count:N0} ファイル";
        if (idle && progressBar.Value == 0 && resultDirectory is null && progressText.Text is
            "入力ファイルを追加してください。" or "出力先を選択して変換を開始できます。")
            progressText.Text = paths.Count == 0 ? "入力ファイルを追加してください。" : "出力先を選択して変換を開始できます。";
    }

    private async Task RunConversion()
    {
        if (operation is not null) return;
        string[] files = paths.ToArray();
        string destination = outputPath.Text;
        using var source = new CancellationTokenSource();
        operation = source;
        resultDirectory = null;
        progressBar.Value = 0;
        progressText.Text = "読み込みを開始しています…";
        summary.Text = "";
        UpdateControls();
        var progress = new Progress<ProgressInfo>(p =>
        {
            if (operation != source) return;
            progressBar.Value = p.Percent;
            progressText.Text = $"{p.Stage}  ｜  {p.Rows:N0} 件・{p.Games:N0} 局";
        });
        try
        {
            ConversionResult result = await Task.Run(() => Converter.Convert(files, destination, progress, source.Token));
            resultDirectory = result.Directory;
            ConversionReport r = result.Report;
            progressBar.Value = 100;
            progressText.Text = r.OutputGames == 0 ? "完了（アップロード対象なし）" : "変換完了";
            summary.Text = $"出力 {r.OutputGames:N0} 局（1分 {r.OneMinute:N0} ／ 5分 {r.FiveMinute:N0}）  ・  {r.OutputFiles:N0} ファイル\r\n" +
                $"読み込み {r.InputRows:N0} 件 ／ 重複 {r.DuplicateRows:N0} 件 ／ 矛盾 {r.ConflictingGames:N0} 局 ／ 不正 {r.InvalidRows:N0} 件 ／ 対象外 {r.ExcludedRows:N0} 件\r\n" +
                $"出力先：{result.Directory}\r\n" +
                "scout-processed-*.ndjson を管理サイトにアップロードしてください。詳細は report.json・issues.log を確認できます。";
        }
        catch (OperationCanceledException)
        {
            progressText.Text = "変換を中止しました。";
            summary.Text = "中止した実行の出力は確定していません。";
        }
        catch (Exception e)
        {
            progressText.Text = "変換に失敗しました。";
            summary.Text = e.Message;
            ShowError("変換できませんでした", e.Message);
        }
        finally
        {
            operation = null;
            UpdateControls();
            if (closeAfterCancel) Close();
        }
    }

    private void OpenOutput()
    {
        if (resultDirectory is null) return;
        try { Process.Start(new ProcessStartInfo(resultDirectory) { UseShellExecute = true }); }
        catch (Exception e) { ShowError("出力先を開けませんでした", e.Message); }
    }

    private void ShowError(string title, string detail) => MessageBox.Show(this, detail, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
}
