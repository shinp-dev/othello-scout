using System.Text.Json;
using Scout.Processor;

namespace Scout.Processor.Windows;

internal sealed class SyncForm : Form
{
    readonly TextBox password=new(){UseSystemPasswordChar=true,Dock=DockStyle.Fill};
    readonly TextBox log=new(){Multiline=true,ReadOnly=true,ScrollBars=ScrollBars.Vertical,Dock=DockStyle.Fill};
    readonly Button go=new(){Text="差分整理・登録",AutoSize=true},stop=new(){Text="中止",AutoSize=true,Enabled=false},offline=new(){Text="ローカル変換（旧形式）",AutoSize=true};
    CancellationTokenSource? running;
    public SyncForm()
    {
        Text="Othello Scout 棋譜整理・配布ツール";ClientSize=new(720,440);MinimumSize=new(560,360);
        Font=new("Yu Gothic UI",10);StartPosition=FormStartPosition.CenterScreen;
        var table=new TableLayoutPanel{Dock=DockStyle.Fill,Padding=new(20),ColumnCount=1,RowCount=5};
        table.RowStyles.Add(new(SizeType.Absolute,65));table.RowStyles.Add(new(SizeType.Absolute,28));table.RowStyles.Add(new(SizeType.Absolute,32));table.RowStyles.Add(new(SizeType.Absolute,48));table.RowStyles.Add(new(SizeType.Percent,100));
        table.Controls.Add(new Label{Text="サーバー差分整理\r\n新着生棋譜だけを取得し、検証・正規化・差分登録します。",Dock=DockStyle.Fill},0,0);
        table.Controls.Add(new Label{Text="管理サイトのパスワード（保存しません）",Dock=DockStyle.Fill},0,1);table.Controls.Add(password,0,2);
        var actions=new FlowLayoutPanel{Dock=DockStyle.Fill};actions.Controls.AddRange([go,stop,offline]);table.Controls.Add(actions,0,3);table.Controls.Add(log,0,4);Controls.Add(table);
        go.Click+=async(_,_)=>await Sync();stop.Click+=(_,_)=>running?.Cancel();offline.Click+=(_,_)=>new MainForm([]).ShowDialog(this);
        FormClosing+=(_,e)=>{if(running!=null){e.Cancel=true;running.Cancel();}};
    }
    async Task Sync()
    {
        if(running!=null||string.IsNullOrWhiteSpace(password.Text))return;
        using var cts=new CancellationTokenSource();running=cts;go.Enabled=offline.Enabled=password.Enabled=false;stop.Enabled=true;log.Clear();
        try
        {
            using var sync=new ScoutSync(password.Text,cts.Token);
            var progress=new Progress<string>(s=>{log.Text=s;});
            var result=await Task.Run(()=>sync.Run(progress),cts.Token);
            log.Text="完了\r\n"+JsonSerializer.Serialize(result,new JsonSerializerOptions{WriteIndented=true});
        }
        catch(OperationCanceledException){log.Text="中断しました。次回はサーバーの確定位置から再開します。";}
        catch(Exception e){log.Text=e.Message+"\r\n再実行すると確定位置から再開できます。";}
        finally{running=null;password.Clear();go.Enabled=offline.Enabled=password.Enabled=true;stop.Enabled=false;}
    }
}
