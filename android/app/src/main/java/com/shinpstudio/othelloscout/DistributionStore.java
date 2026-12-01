package com.shinpstudio.othelloscout;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.content.ContentValues;
import org.json.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.function.Consumer;

final class DistributionStore extends SQLiteOpenHelper {
    static final String BASE="https://othello-scout-api.othello-scout-collector.workers.dev/api/distribution";
    private static DistributionStore shared;
    static synchronized DistributionStore get(Context context){if(shared==null)shared=new DistributionStore(context.getApplicationContext());return shared;}
    final File temp;
    private volatile boolean busy;
    final Map<String,String> branchCache=new LinkedHashMap<String,String>(64,0.75f,true){
        protected boolean removeEldestEntry(Map.Entry<String,String> e){return size()>64;}
    };
    DistributionStore(Context context){super(context,"scout-distribution.sqlite",null,2);temp=new File(context.getCacheDir(),"scout-distribution.part");setWriteAheadLoggingEnabled(true);}
    @Override public void onCreate(SQLiteDatabase db){
        db.execSQL("CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)");
        db.execSQL("CREATE TABLE files(id TEXT PRIMARY KEY,seq INTEGER UNIQUE NOT NULL,hash TEXT NOT NULL)");
        db.execSQL("CREATE TABLE download(id TEXT PRIMARY KEY,offset INTEGER NOT NULL,chain TEXT NOT NULL)");
        db.execSQL("CREATE TABLE games(source TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,seq INTEGER NOT NULL,deleted INTEGER NOT NULL,mode INTEGER,dated TEXT,black TEXT,white TEXT,br REAL,wr REAL,br_after REAL,wr_after REAL,steps TEXT,record TEXT,PRIMARY KEY(source,id)) WITHOUT ROWID");
        db.execSQL("CREATE INDEX games_black ON games(mode,black,dated DESC) WHERE deleted=0");
        db.execSQL("CREATE INDEX games_white ON games(mode,white,dated DESC) WHERE deleted=0");
        db.execSQL("CREATE INDEX games_steps ON games(mode,steps) WHERE deleted=0");
        db.execSQL("CREATE INDEX games_br ON games(mode,br,steps) WHERE deleted=0");
        db.execSQL("CREATE INDEX games_wr ON games(mode,wr,steps) WHERE deleted=0");
    }
    @Override public void onUpgrade(SQLiteDatabase db,int a,int b){
        if(a==1&&b==2){
            db.execSQL("ALTER TABLE games ADD COLUMN br_after REAL");
            db.execSQL("ALTER TABLE games ADD COLUMN wr_after REAL");
            try(Cursor c=db.rawQuery("SELECT source,id,record FROM games WHERE deleted=0",null)){
                while(c.moveToNext()){
                    JSONObject g=new JSONObject(c.getString(2));ContentValues v=new ContentValues();
                    if(!g.isNull("br_after"))v.put("br_after",g.getDouble("br_after"));else v.putNull("br_after");
                    if(!g.isNull("wr_after"))v.put("wr_after",g.getDouble("wr_after"));else v.putNull("wr_after");
                    db.update("games",v,"source=? AND id=?",new String[]{c.getString(0),c.getString(1)});
                }
            }catch(JSONException e){throw new IllegalStateException("Invalid stored game",e);}
        }else throw new IllegalStateException("Unsupported distribution schema");
    }
    static String hash(byte[] bytes)throws Exception{
        byte[] digest=MessageDigest.getInstance("SHA-256").digest(bytes);StringBuilder b=new StringBuilder();
        for(byte x:digest){b.append(Character.forDigit((x&255)>>>4,16));b.append(Character.forDigit(x&15,16));}return b.toString();
    }
    static String hash(String s)throws Exception{return hash(s.getBytes(StandardCharsets.UTF_8));}
    static String zero(){return String.join("",Collections.nCopies(64,"0"));}
    static void require(boolean ok,String message)throws IOException{if(!ok)throw new IOException(message);}
    static String meta(SQLiteDatabase db,String k){try(Cursor c=db.rawQuery("SELECT v FROM meta WHERE k=?",new String[]{k})){return c.moveToFirst()?c.getString(0):"";}}
    static void meta(SQLiteDatabase db,String k,String v){db.execSQL("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)",new Object[]{k,v});}
    static long count(SQLiteDatabase db,String sql,String... args){try(Cursor c=db.rawQuery(sql,args)){return c.moveToFirst()?c.getLong(0):0;}}
    static HttpURLConnection connect(String path)throws IOException{
        HttpURLConnection c=(HttpURLConnection)new URL(BASE+path).openConnection();
        c.setConnectTimeout(15000);c.setReadTimeout(30000);c.setInstanceFollowRedirects(false);
        c.setRequestProperty("Accept-Encoding","identity");
        int code=c.getResponseCode();if(code!=200){c.disconnect();throw new IOException("配布 API HTTP "+code);}return c;
    }
    static byte[] read(InputStream in,int limit)throws IOException{
        try(InputStream input=in;ByteArrayOutputStream out=new ByteArrayOutputStream()){
            byte[] buf=new byte[8192];int n;while((n=input.read(buf))!=-1){require(out.size()+n<=limit,"応答サイズ超過");out.write(buf,0,n);}return out.toByteArray();
        }
    }
    synchronized boolean start(Consumer<String> progress,Runnable complete){
        if(busy)return false;busy=true;
        new Thread(()->{try{sync(progress);progress.accept("取得完了");}catch(Exception e){progress.accept("取得中断："+e.getMessage()+"（再実行で再開）");}finally{busy=false;complete.run();}},"scout-distribution").start();
        return true;
    }
    void sync(Consumer<String> progress)throws Exception{
        SQLiteDatabase db=getWritableDatabase();
        JSONObject manifest;
        HttpURLConnection conn=connect("/manifest");
        try{manifest=new JSONObject(new String(read(conn.getInputStream(),8*1024*1024),StandardCharsets.UTF_8));}finally{conn.disconnect();}
        require(manifest.getInt("version")==2,"未対応データ形式");
        String dataset=manifest.getString("dataset");require(dataset.matches("[a-f0-9]{32}"),"データセットID不正");
        JSONArray files=manifest.getJSONArray("files");long sequence=manifest.getLong("sequence");
        require(sequence==files.length(),"配布連番不正");
        // Validate the entire manifest before changing an existing data set.
        for(int i=0;i<files.length();i++){
            JSONObject f=files.getJSONObject(i);
            require(f.getLong("sequence")==i+1&&f.getString("format").equals("ndjson")&&f.getString("state").equals("published")&&f.getString("hash_algorithm").equals("sha256-part-chain")&&f.getString("id").matches("[a-f0-9]{32}")&&f.getString("hash").matches("[a-f0-9]{64}")&&f.getLong("size")>0&&f.getLong("size")<=32*1024*1024,"不正な配布ファイル");
        }
        if(!dataset.equals(meta(db,"dataset"))){
            resetDataset(db,dataset);
            temp.delete();synchronized(branchCache){branchCache.clear();}
        }
        for(int i=0;i<files.length();i++){
            JSONObject f=files.getJSONObject(i);String id=f.getString("id"),sha=f.getString("hash");long seq=f.getLong("sequence"),size=f.getLong("size");
            try(Cursor c=db.rawQuery("SELECT id,hash FROM files WHERE seq=?",new String[]{Long.toString(seq)})){
                if(c.moveToFirst()){require(id.equals(c.getString(0))&&sha.equals(c.getString(1)),"公開済みファイルが変更されました");continue;}
            }
            require(count(db,"SELECT COUNT(*) FROM files")==seq-1,"配布順序不正");
            long offset=0;String chain=zero();
            try(Cursor c=db.rawQuery("SELECT offset,chain FROM download WHERE id=?",new String[]{id})){
                if(c.moveToFirst()&&temp.isFile()&&temp.length()>=c.getLong(0)){offset=c.getLong(0);chain=c.getString(1);}
            }
            db.execSQL("DELETE FROM download WHERE id<>?",new Object[]{id});
            try(RandomAccessFile out=new RandomAccessFile(temp,"rw")){
                out.setLength(offset);out.seek(offset);
                while(offset<size){
                    HttpURLConnection part=connect("/files/"+id+"/part?offset="+offset);
                    byte[] bytes;String partHash;long next;
                    try{bytes=read(part.getInputStream(),65536);partHash=part.getHeaderField("X-Part-SHA256");next=Long.parseLong(part.getHeaderField("X-Next-Offset"));}finally{part.disconnect();}
                    require(bytes.length>0&&next==offset+bytes.length&&next<=size&&hash(bytes).equals(partHash),"分割データ整合性エラー");
                    chain=hash(chain+":"+partHash);out.write(bytes);out.getFD().sync();offset=next;
                    db.execSQL("INSERT OR REPLACE INTO download(id,offset,chain) VALUES(?,?,?)",new Object[]{id,offset,chain});
                    progress.accept("配布 "+(i+1)+"/"+files.length()+"　"+offset+"/"+size+" B");
                }
            }
            if(!sha.equals(chain)){db.execSQL("DELETE FROM download WHERE id=?",new Object[]{id});temp.delete();throw new IOException("ファイル整合性エラー");}
            importFile(db,temp,f,seq);
            temp.delete();synchronized(branchCache){branchCache.clear();}
        }
    }
    static void resetDataset(SQLiteDatabase db,String dataset){
        db.beginTransaction();
        try{db.execSQL("DELETE FROM games");db.execSQL("DELETE FROM files");db.execSQL("DELETE FROM download");meta(db,"dataset",dataset);meta(db,"valid_count","0");db.setTransactionSuccessful();}
        finally{db.endTransaction();}
    }
    // Entire file is transactional. Interrupted import rolls back both games and file marker.
    static void importFile(SQLiteDatabase db,File temp,JSONObject f,long seq)throws Exception{
        db.beginTransaction();
        try(BufferedReader r=new BufferedReader(new InputStreamReader(new FileInputStream(temp),StandardCharsets.UTF_8),65536)){
            String line;long rows=0,validDelta=0;
            while((line=r.readLine())!=null){
                require(line.length()<=65536,"行サイズ超過");JSONObject delta=new JSONObject(line);
                String source=delta.getString("source"),id=delta.getString("id"),sha=delta.getString("hash");
                require(source.matches("[a-z][a-z0-9_-]{0,31}")&&id.matches("[A-Za-z0-9_-]{1,100}"),"対局ID不正");
                String previous=delta.isNull("previous_hash")?null:delta.getString("previous_hash");
                String old=null;boolean oldValid=false;
                try(Cursor c=db.rawQuery("SELECT hash,deleted FROM games WHERE source=? AND id=?",new String[]{source,id})){if(c.moveToFirst()){old=c.getString(0);oldValid=c.getInt(1)==0;}}
                require(Objects.equals(old,previous),"対局更新順序エラー");
                boolean deleted=delta.isNull("record");validDelta+=(deleted?0:1)-(oldValid?1:0);String record=deleted?null:delta.getString("record");
                require(hash(deleted?"!"+source+":"+id:record).equals(sha),"棋譜ハッシュ不一致");
                ContentValues v=new ContentValues();v.put("source",source);v.put("id",id);v.put("hash",sha);v.put("seq",seq);v.put("deleted",deleted?1:0);
                if(!deleted){
                    JSONObject g=new JSONObject(record);int mode=g.getInt("mode");require(g.getInt("schema")==1&&source.equals(g.getString("source"))&&id.equals(g.getString("id"))&&(mode==1||mode==5),"棋譜形式不正");
                    JSONArray moves=g.getJSONArray("moves");require(moves.length()>0&&moves.length()<=128&&moves.getInt(0)==37,"正規化棋譜不正");
                    StringBuilder steps=new StringBuilder();
                    for(int j=0;j<moves.length();j++){int m=moves.getInt(j);require(m>=-1&&m<64,"着手不正");int n=m==-1?255:m;steps.append(Character.forDigit(n>>>4,16)).append(Character.forDigit(n&15,16));}
                    v.put("mode",mode);v.put("dated",g.getString("date"));v.put("black",g.getString("black"));v.put("white",g.getString("white"));if(!g.isNull("br"))v.put("br",g.getDouble("br"));if(!g.isNull("wr"))v.put("wr",g.getDouble("wr"));if(!g.isNull("br_after"))v.put("br_after",g.getDouble("br_after"));if(!g.isNull("wr_after"))v.put("wr_after",g.getDouble("wr_after"));v.put("steps",steps.toString());v.put("record",record);
                }
                require(db.insertWithOnConflict("games",null,v,SQLiteDatabase.CONFLICT_REPLACE)!=-1,"棋譜保存エラー");rows++;
            }
            require(rows==f.getLong("records"),"レコード数不一致");
            String oldCount=meta(db,"valid_count");meta(db,"valid_count",Long.toString((oldCount.isEmpty()?0:Long.parseLong(oldCount))+validDelta));
            db.execSQL("INSERT INTO files(id,seq,hash) VALUES(?,?,?)",new Object[]{f.getString("id"),seq,f.getString("hash")});
            db.execSQL("DELETE FROM download WHERE id=?",new Object[]{f.getString("id")});db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    JSONObject info()throws Exception{
        SQLiteDatabase db=getReadableDatabase();return new JSONObject().put("dataset",meta(db,"dataset")).put("games",(meta(db,"valid_count").isEmpty()?0:Long.parseLong(meta(db,"valid_count")))).put("files",count(db,"SELECT COUNT(*) FROM files")).put("busy",busy);
    }
    String pool(int mode,String path,String band)throws Exception{
        require((mode==1||mode==5)&&path.matches("([0-3][0-9a-f]|ff)*")&&path.length()<=256,"抽出条件不正");
        String cache=mode+":"+path+":"+band;
        synchronized(branchCache){if(branchCache.containsKey(cache))return branchCache.get(cache);}
        SQLiteDatabase db=getReadableDatabase();String rating=(path.length()/2)%2==0?"br":"wr";
        String where="mode=? AND deleted=0 AND steps>=? AND steps<?";
        String[] args={Integer.toString(mode),path,path+"z"};long matching=count(db,"SELECT COUNT(*) FROM games WHERE "+where,args);
        JSONArray counts=new JSONArray(),all=new JSONArray();long total=0,allTotal=0;
        String low=null,high=null;
        if(!band.equals("all")){String[] b=band.split(":");require(b.length==2,"レート帯不正");low=Double.toString(Double.parseDouble(b[0]));high=Double.toString(Double.parseDouble(b[1]));}
        String aggregate=low==null?"COUNT(*)":"SUM(CASE WHEN "+rating+">=CAST(? AS REAL) AND "+rating+"<CAST(? AS REAL) THEN 1 ELSE 0 END)";
        ArrayList<String> queryArgs=new ArrayList<>();queryArgs.add(Integer.toString(path.length()+1));if(low!=null){queryArgs.add(low);queryArgs.add(high);}Collections.addAll(queryArgs,args);queryArgs.add(Integer.toString(path.length()));
        try(Cursor c=db.rawQuery("SELECT substr(steps,?,2) next,COUNT(*),"+aggregate+" FROM games WHERE "+where+" AND length(steps)>CAST(? AS INTEGER) GROUP BY next ORDER BY 2 DESC,next",queryArgs.toArray(new String[0]))){
            while(c.moveToNext()){int step=Integer.parseInt(c.getString(0),16);if(step==255)step=-1;long n=c.getLong(1),m=c.getLong(2);all.put(new JSONArray().put(step).put(n));allTotal+=n;if(m>0){counts.put(new JSONArray().put(step).put(m));total+=m;}}
        }
        String result=new JSONObject().put("matching",matching).put("counts",counts).put("total",total).put("all",all).put("allTotal",allTotal).toString();
        synchronized(branchCache){branchCache.put(cache,result);}return result;
    }
    String accountPool(int mode,String player,String color,String band,int days,String path)throws Exception{
        require((mode==1||mode==5)&&player.length()<=80&&path.matches("([0-3][0-9a-f]|ff)*")&&path.length()<=256,"抽出条件不正");
        String key="account:"+mode+":"+player+":"+color+":"+band+":"+days+":"+path;
        synchronized(branchCache){if(branchCache.containsKey(key))return branchCache.get(key);}
        ArrayList<String> args=new ArrayList<>();args.add(Integer.toString(mode));args.add(path);args.add(path+"z");
        StringBuilder where=new StringBuilder("deleted=0 AND mode=? AND steps>=? AND steps<? AND (");
        String[] range=band.equals("all")?null:band.split(":");
        require(range==null||range.length==2,"レート帯不正");
        boolean black=!color.equals("白"),white=!color.equals("黒");
        if(black){where.append("(black=?");args.add(player);if(range!=null){where.append(" AND wr>=CAST(? AS REAL) AND wr<CAST(? AS REAL)");Collections.addAll(args,range);}where.append(")");}
        if(white){if(black)where.append(" OR ");where.append("(white=?");args.add(player);if(range!=null){where.append(" AND br>=CAST(? AS REAL) AND br<CAST(? AS REAL)");Collections.addAll(args,range);}where.append(")");}
        where.append(")");
        if(days>0){where.append(" AND julianday(dated)>=julianday(?)");args.add(java.time.Instant.ofEpochMilli(System.currentTimeMillis()-days*86400000L).toString());}
        SQLiteDatabase db=getReadableDatabase();long reached=count(db,"SELECT COUNT(*) FROM games WHERE "+where,args.toArray(new String[0]));
        args.add(0,Integer.toString(path.length()+1));args.add(Integer.toString(path.length()));
        JSONArray counts=new JSONArray();long total=0;
        try(Cursor c=db.rawQuery("SELECT substr(steps,?,2) next,COUNT(*) FROM games WHERE "+where+" AND length(steps)>CAST(? AS INTEGER) GROUP BY next ORDER BY 2 DESC,next",args.toArray(new String[0]))){
            while(c.moveToNext()){int step=Integer.parseInt(c.getString(0),16);long n=c.getLong(1);counts.put(new JSONArray().put(step==255?-1:step).put(n));total+=n;}
        }
        String result=new JSONObject().put("reached",reached).put("counts",counts).put("total",total).toString();
        synchronized(branchCache){branchCache.put(key,result);}return result;
    }
    // Query accounts by indexed colour and date, without loading the entire distribution.
    JSONArray account(int mode,String player,int limit)throws Exception{
        require((mode==1||mode==5)&&player.length()<=80,"アカウント不正");limit=Math.max(1,Math.min(1000,limit));
        JSONArray result=new JSONArray();
        try(Cursor c=getReadableDatabase().rawQuery("SELECT record FROM games WHERE deleted=0 AND mode=? AND (black=? OR white=?) ORDER BY dated DESC LIMIT ?",new String[]{Integer.toString(mode),player,player,Integer.toString(limit)})){
            while(c.moveToNext())result.put(new JSONObject(c.getString(0)));
        }return result;
    }
    JSONObject players(int mode,String sort,String search,int limit,String nicknameIds)throws Exception{
        require((mode==1||mode==5)&&search.length()<=100,"抽出条件不正");limit=Math.max(1,Math.min(limit,10000));
        SQLiteDatabase db=getReadableDatabase();String m=Integer.toString(mode);
                String cte="WITH p AS (SELECT black id,COALESCE(br_after,br) rating,dated, games.id game_id FROM games WHERE mode=? AND deleted=0 UNION ALL SELECT white,COALESCE(wr_after,wr),dated,games.id FROM games WHERE mode=? AND deleted=0), a AS (SELECT id,COUNT(*) n,rating,MAX(CASE WHEN rating IS NOT NULL THEN dated||'|'||game_id END) latest FROM p GROUP BY id) ";
        JSONArray aliases=new JSONArray(nicknameIds);require(aliases.length()<=512,"検索条件が多すぎます");
        ArrayList<String> args=new ArrayList<>(Arrays.asList(m,m,search.toLowerCase(Locale.ROOT)));
        StringBuilder condition=new StringBuilder("instr(a.id,?)>0");
        if(aliases.length()>0){
            condition.append(" OR a.id IN (");
            for(int i=0;i<aliases.length();i++){if(i>0)condition.append(",");condition.append("?");args.add(aliases.getString(i));}
            condition.append(")");
        }
        String[] countArgs=args.toArray(new String[0]);args.add(Integer.toString(limit));
        String order=sort.equals("asc")?"a.rating IS NULL,a.rating,a.id":sort.equals("id")?"a.id":"a.rating IS NULL,a.rating DESC,a.id";
        JSONArray result=new JSONArray();
        try(Cursor c=db.rawQuery(cte+"SELECT a.id,a.n,a.rating FROM a WHERE "+condition+" ORDER BY "+order+" LIMIT ?",args.toArray(new String[0]))){
            long matched=0;while(c.moveToNext()){matched++;result.put(new JSONObject().put("id",c.getString(0)).put("count",c.getLong(1)).put("rating",c.isNull(2)?JSONObject.NULL:c.getDouble(2)));}
            return new JSONObject().put("items",result).put("matched",count(db,cte+"SELECT COUNT(*) FROM a WHERE "+condition,countArgs)).put("games",count(db,"SELECT COUNT(*) FROM games WHERE deleted=0 AND mode=?",m));
        }
    }
}
