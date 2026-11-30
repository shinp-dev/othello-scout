package com.shinpstudio.othelloscout;

import android.app.Activity;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;

public final class ScoutEngine {
    private static final boolean AVAILABLE;
    static { boolean ok; try{System.loadLibrary("scout_edax");ok=true;}catch(LinkageError e){ok=false;} AVAILABLE=ok; }
    private final Activity activity;
    private final WebView web;
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private final AtomicLong current=new AtomicLong();
    private static final AtomicLong serial=new AtomicLong();
    private volatile boolean closed;
    public ScoutEngine(Activity activity,WebView web){this.activity=activity;this.web=web;}
    @JavascriptInterface public boolean available(){return AVAILABLE;}
    @JavascriptInterface public void cancel(){long old=current.getAndSet(0);if(AVAILABLE&&old!=0)nativeCancel(old);}
    @JavascriptInterface public synchronized void request(int token,String board,int side,String book,int level,int threads){
        cancel();
        if(closed||!AVAILABLE){reply(token,null,"Edax未同梱");return;}
        final long request=serial.incrementAndGet();current.set(request);
        worker.execute(()->{
            if(current.get()!=request)return;
            try{
                if(side!=1&&side!=-1)throw new IllegalArgumentException("手番");
                JSONArray a=new JSONArray(board);
                if(a.length()!=64)throw new IllegalArgumentException("盤面");
                long player=0,opponent=0;int empties=0;
                for(int i=0;i<64;i++){int v=a.getInt(i);if(v==side)player|=1L<<i;else if(v==-side)opponent|=1L<<i;else if(v==0)empties++;else throw new IllegalArgumentException("石");}
                String eval=asset("eval.dat"),selected=empties<=8?null:asset("tiger".equals(book)?"tiger.book":"depth40.book");
                if(current.get()!=request)return;
                int[] r=nativeAnalyze(player,opponent,side==1?0:1,empties<=8?18:Math.max(1,Math.min(18,level)),empties<=8?10000:500,Math.max(1,Math.min(8,threads)),eval,selected,request);
                if(current.get()!=request)return;
                JSONObject values=new JSONObject(),kinds=new JSONObject();
                if(r.length%5!=0)throw new IllegalStateException("不正な解析結果");
                for(int i=0;i<r.length;i+=5){values.put(String.valueOf(r[i]),r[i+1]);kinds.put(String.valueOf(r[i]),r[i+2]);}
                JSONObject result=new JSONObject();result.put("values",values);result.put("kinds",kinds);
                reply(token,result,null);
            }catch(Throwable e){if(current.get()==request)reply(token,null,e.getMessage()==null?"Edax解析失敗":e.getMessage());}
            finally{current.compareAndSet(request,0);}
        });
    }
    private String asset(String name)throws IOException{
        File dir=new File(activity.getFilesDir(),"edax-scout-v1");if(!dir.isDirectory()&&!dir.mkdirs())throw new IOException("Edax保存先");
        File f=new File(dir,name);
        if(f.isFile()&&f.length()>0)return f.getAbsolutePath();
        File tmp=new File(dir,name+".tmp");
        try(InputStream in=activity.getAssets().open("edax/"+name);OutputStream out=new BufferedOutputStream(new FileOutputStream(tmp))){byte[] buf=new byte[65536];int n;while((n=in.read(buf))!=-1)out.write(buf,0,n);}
        if(!tmp.renameTo(f))throw new IOException("Edax asset install");
        return f.getAbsolutePath();
    }
    private void reply(int token,JSONObject result,String error){if(closed)return;String js="window.scoutEdaxReply&&window.scoutEdaxReply("+token+","+(result==null?"null":result.toString())+","+(error==null?"null":JSONObject.quote(error))+")";activity.runOnUiThread(()->{if(!closed)web.evaluateJavascript(js,null);});}
    public synchronized void close(){closed=true;cancel();worker.shutdownNow();}
    private static native int[] nativeAnalyze(long player,long opponent,int side,int level,int time,int threads,String eval,String book,long request);
    private static native void nativeCancel(long request);
}
