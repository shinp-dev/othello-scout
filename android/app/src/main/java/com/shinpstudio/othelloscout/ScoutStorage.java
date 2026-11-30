package com.shinpstudio.othelloscout;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.util.AtomicFile;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Sample database and disposable, versioned binary research cache. */
public final class ScoutStorage extends SQLiteOpenHelper {
    private static final int MAX_JSON=8*1024*1024, MAX_TREE=8*1024*1024;
    private final File treeDir;
    public ScoutStorage(Context context) {
        super(context.getApplicationContext(), "scout-games.db", null, 1);
        treeDir=new File(context.getFilesDir(),"scout-trees-v1");
        treeDir.mkdirs();
    }
    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE games (id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, mode INTEGER NOT NULL, played TEXT NOT NULL, black TEXT NOT NULL, white TEXT NOT NULL, br INTEGER NOT NULL, wr INTEGER NOT NULL, result INTEGER NOT NULL, moves TEXT NOT NULL)");
        db.execSQL("CREATE INDEX games_black ON games(mode,black)");
        db.execSQL("CREATE INDEX games_white ON games(mode,white)");
        db.execSQL("CREATE INDEX games_br ON games(mode,br)");
        db.execSQL("CREATE INDEX games_wr ON games(mode,wr)");
        db.execSQL("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    }
    @Override public void onUpgrade(SQLiteDatabase db,int from,int to) { throw new IllegalStateException("Explicit migration required"); }
    private boolean matches(SQLiteDatabase db,String revision) {
        try(Cursor c=db.rawQuery("SELECT value FROM meta WHERE key='sample_revision'",null)) { return c.moveToFirst()&&revision.equals(c.getString(0)); }
    }
    @JavascriptInterface public synchronized String readGames(String revision) {
        if(!"sample-v1".equals(revision))return "";
        try {
            SQLiteDatabase db=getReadableDatabase();
            if(!matches(db,revision))return "";
            JSONArray out=new JSONArray();
            try(Cursor c=db.rawQuery("SELECT id,seq,mode,played,black,white,br,wr,result,moves FROM games ORDER BY seq",null)){
                while(c.moveToNext()){
                    JSONObject g=new JSONObject();
                    g.put("id",c.getString(0));g.put("seq",c.getLong(1));g.put("mode",c.getInt(2));g.put("date",c.getString(3));g.put("black",c.getString(4));g.put("white",c.getString(5));g.put("br",c.getInt(6));g.put("wr",c.getInt(7));g.put("result",c.getInt(8));g.put("moves",new JSONArray(c.getString(9)));out.put(g);
                }
            }
            return out.toString();
        }catch(Exception e){return "";}
    }
    @JavascriptInterface public synchronized boolean seedGames(String revision,String json) {
        if(!"sample-v1".equals(revision)||json==null||json.length()>MAX_JSON)return false;
        SQLiteDatabase db=getWritableDatabase();
        if(matches(db,revision))return true;
        try {
            JSONArray rows=new JSONArray(json);
            if(rows.length()!=240)return false;
            db.beginTransaction();
            try {
                for(int i=0;i<rows.length();i++){
                    JSONObject g=rows.getJSONObject(i);
                    String id=g.getString("id"),black=g.getString("black"),white=g.getString("white");
                    int mode=g.getInt("mode"),result=g.getInt("result");JSONArray moves=g.getJSONArray("moves");
                    if(!id.startsWith("sample-")||!black.startsWith("sample_")||!white.startsWith("sample_")||(mode!=1&&mode!=5)||result< -1||result>1||moves.length()>120)throw new IllegalArgumentException("Invalid sample");
                    ContentValues v=new ContentValues();
                    v.put("id",id);v.put("seq",g.getLong("seq"));v.put("mode",mode);v.put("played",g.getString("date"));v.put("black",black);v.put("white",white);v.put("br",g.getInt("br"));v.put("wr",g.getInt("wr"));v.put("result",result);v.put("moves",moves.toString());db.insertOrThrow("games",null,v);
                }
                ContentValues meta=new ContentValues();meta.put("key","sample_revision");meta.put("value",revision);db.insertOrThrow("meta",null,meta);
                db.setTransactionSuccessful();
            }finally{db.endTransaction();}
            return true;
        }catch(Exception e){return false;}
    }
    private AtomicFile treeFile(String key)throws Exception {
        if(key==null||key.length()>512||!key.startsWith("sample-v1-"))throw new IllegalArgumentException("Invalid cache key");
        byte[] hash=MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8));
        StringBuilder name=new StringBuilder();for(byte b:hash)name.append(String.format(java.util.Locale.ROOT,"%02x",b&255));
        return new AtomicFile(new File(treeDir,name+".bin"));
    }
    @JavascriptInterface public synchronized String readTree(String key) {
        try{
            AtomicFile f=treeFile(key);
            if(f.getBaseFile().length()>MAX_TREE)return "";
            byte[] bytes=f.readFully();
            return bytes.length<=MAX_TREE?Base64.encodeToString(bytes,Base64.NO_WRAP):"";
        }catch(Exception e){return "";}
    }
    @JavascriptInterface public synchronized boolean writeTree(String key,String encoded) {
        if(encoded==null||encoded.length()>MAX_TREE*2)return false;
        try{
            byte[] bytes=Base64.decode(encoded,Base64.DEFAULT);
            if(bytes.length<28||bytes.length>MAX_TREE||bytes.length%28!=0)return false;
            AtomicFile f=treeFile(key);FileOutputStream out=f.startWrite();
            try{out.write(bytes);f.finishWrite(out);}catch(Exception e){f.failWrite(out);return false;}
            // The raw game DB is authoritative; old caches may be discarded.
            File[] files=treeDir.listFiles((dir,name)->name.endsWith(".bin"));
            if(files!=null&&files.length>64){
                java.util.Arrays.sort(files,java.util.Comparator.comparingLong(File::lastModified));
                for(int i=0;i<files.length-64;i++)if(!files[i].equals(f.getBaseFile()))new AtomicFile(files[i]).delete();
            }
            return true;
        }catch(Exception e){return false;}
    }
}
