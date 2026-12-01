package com.shinpstudio.othelloscout;

import android.app.Instrumentation;
import android.app.Activity;
import android.os.Bundle;
import android.database.sqlite.SQLiteDatabase;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;

public final class DistributionInstrumentation extends Instrumentation {
    private boolean benchmark;
    @Override public void onCreate(Bundle arguments){super.onCreate(arguments);benchmark="true".equals(arguments.getString("benchmark"));start();}
    static void assertTrue(boolean value,String message)throws Exception{if(!value)throw new Exception(message);}
    static JSONObject delta(String id,String previous,Double rating,boolean deleted)throws Exception{
        JSONObject game=new JSONObject().put("schema",1).put("source","quest").put("id",id).put("mode",5)
            .put("date","2026-12-01T00:00:00Z").put("black","p").put("white","q").put("br",rating==null?JSONObject.NULL:rating)
            .put("moves",new JSONArray().put(37));
        String record=deleted?null:game.toString();
        return new JSONObject().put("source","quest").put("id",id).put("previous_hash",previous==null?JSONObject.NULL:previous)
            .put("hash",DistributionStore.hash(deleted?"!quest:"+id:record)).put("record",deleted?JSONObject.NULL:record);
    }
    static void apply(SQLiteDatabase db,File file,int seq,JSONObject... rows)throws Exception{
        try(Writer out=new OutputStreamWriter(new FileOutputStream(file),StandardCharsets.UTF_8)){for(JSONObject row:rows)out.write(row+"\n");}
        JSONObject f=new JSONObject().put("id","test"+seq).put("hash","test"+seq).put("records",rows.length);
        DistributionStore.importFile(db,file,f,seq);
    }
    void benchmark(Bundle result)throws Exception {
        File file=new File(getTargetContext().getCacheDir(),"benchmark.sqlite"),fixture=new File(getTargetContext().getCacheDir(),"benchmark.ndjson");
        SQLiteDatabase.deleteDatabase(file);
        long start=android.os.SystemClock.elapsedRealtime(),importMs=0,maxPss=0,maxJava=0;
        StringBuilder metrics=new StringBuilder();
        DistributionStore local=new DistributionStore(getTargetContext());
        try(SQLiteDatabase db=SQLiteDatabase.openOrCreateDatabase(file,null)){
            local.onCreate(db);db.enableWriteAheadLogging();
            String moves="[37,43,18,29,45,53,42,41,51,34,44,59,26,10,33,32,25,19,50,60,20,24,17,11,2,58,21,3,4,12,38,22,1,47,5,9,13,14,0,8,16,-1,6,-1,40,-1,48,-1,7,15,23,31,30,-1,46,-1,54,62,63,55,39,57,56,61,58]";
            for(int from=0;from<1000000;from+=5000){
                try(Writer out=new BufferedWriter(new OutputStreamWriter(new FileOutputStream(fixture),StandardCharsets.UTF_8),65536)){
                    for(int n=from;n<from+5000;n++){
                        String id="benchmark"+n;
                        JSONObject game=new JSONObject().put("schema",1).put("source","quest").put("id",id).put("mode",n%2==0?5:1)
                            .put("date","2026-12-01T00:00:00Z").put("black","p"+(n%50000)).put("white","q"+(n%40000))
                            .put("br",1600+n%900).put("wr",1700+n%900).put("br_after",1601+n%900).put("wr_after",1699+n%900)
                            .put("moves",new JSONArray(moves));
                        String record=game.toString(),hash=DistributionStore.hash(record);
                        out.write(new JSONObject().put("source","quest").put("id",id).put("hash",hash).put("previous_hash",JSONObject.NULL).put("record",record).toString());out.write("\n");
                    }
                }
                int seq=from/5000+1;
                JSONObject f=new JSONObject().put("id","bench"+seq).put("hash","bench"+seq).put("records",5000);
                long before=android.os.SystemClock.elapsedRealtime();DistributionStore.importFile(db,fixture,f,seq);
                importMs+=android.os.SystemClock.elapsedRealtime()-before;
                android.os.Debug.MemoryInfo mem=new android.os.Debug.MemoryInfo();android.os.Debug.getMemoryInfo(mem);
                maxPss=Math.max(maxPss,mem.getTotalPss());maxJava=Math.max(maxJava,Runtime.getRuntime().totalMemory()-Runtime.getRuntime().freeMemory());
                int n=from+5000;
                if(n==100000||n==1000000){
                    long count=DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE deleted=0");
                    assertTrue(count==n,"Scale benchmark lost games");
                    long q=android.os.SystemClock.elapsedRealtime();
                    long branch=DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE mode=5 AND deleted=0 AND steps>=? AND steps<?","25","25z");
                    assertTrue(branch==n/2,"Scale branch count");
                    q=android.os.SystemClock.elapsedRealtime()-q;
                    String line="BENCHMARK "+n+" rows, elapsed="+(android.os.SystemClock.elapsedRealtime()-start)+" ms, import="+importMs+" ms, prefix query="+q+" ms, peak sampled PSS="+maxPss+" KiB, peak sampled Java="+(maxJava/1024)+" KiB, SQLite="+file.length()+" bytes\n";
                    metrics.append(line);Bundle current=new Bundle();current.putString("stream",line);sendStatus(0,current);
                }
            }
            result.putString("stream",metrics.toString());
        }finally{fixture.delete();SQLiteDatabase.deleteDatabase(file);local.close();}
    }
    @Override public void onStart(){
        Bundle result=new Bundle();
        try{
            if(benchmark){benchmark(result);finish(Activity.RESULT_OK,result);return;}
            DistributionStore local=new DistributionStore(getTargetContext());
            File fixture=new File(getTargetContext().getCacheDir(),"test-fixture.ndjson");
            try(SQLiteDatabase db=SQLiteDatabase.create(null)){
                local.onCreate(db);
                JSONObject a=delta("a",null,null,false),b=delta("b",null,null,false);
                apply(db,fixture,1,a,b);
                assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE deleted=0")==2,"same progression distinct games");
                JSONObject correction=delta("a",a.getString("hash"),2200.0,false);
                apply(db,fixture,2,correction,delta("b",b.getString("hash"),null,true));
                assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE deleted=0")==1,"correction/tombstone");
                assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE br=2200")==1,"metadata correction");
                try{apply(db,fixture,3,delta("c",null,null,false),a);throw new AssertionError("invalid update accepted");}
                catch(IOException expected){}
                assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM games WHERE id='c'")==0,"failed file rollback");
                assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM files")==2,"completion marker");
                DistributionStore.resetDataset(db,"new-generation");assertTrue(DistributionStore.count(db,"SELECT COUNT(*) FROM games")==0&&DistributionStore.count(db,"SELECT COUNT(*) FROM files")==0,"dataset replacement isolation");
            }finally{fixture.delete();}
            local.sync(s->{});
            JSONObject first=local.info();long games=first.getLong("games"),files=first.getLong("files");
            assertTrue(games>0&&files>0,"production data empty");
            local.sync(s->{});
            JSONObject second=local.info();
            assertTrue(second.getLong("files")==files&&second.getLong("games")==games,"duplicate sync");
            JSONObject counts=new JSONObject(local.pool(5,"","all"));
            assertTrue(counts.getLong("matching")>=counts.getLong("total"),"branch statistics");
            SQLiteDatabase production=local.getReadableDatabase();
            String player;
            try(android.database.Cursor c=production.rawQuery("SELECT black FROM games WHERE deleted=0 AND mode=5 LIMIT 1",null)){
                assertTrue(c.moveToFirst(),"account sample");player=c.getString(0);
            }
            JSONObject black=new JSONObject(local.accountPool(5,player,"黒","all",0,""));
            long expected=DistributionStore.count(production,"SELECT COUNT(*) FROM games WHERE deleted=0 AND mode=5 AND black=?",player);
            assertTrue(black.getLong("reached")==expected,"indexed account colour aggregation");
            JSONObject band=new JSONObject(local.accountPool(5,player,"黒","1800:2200",0,""));
            expected=DistributionStore.count(production,"SELECT COUNT(*) FROM games WHERE deleted=0 AND mode=5 AND black=? AND wr>=1800 AND wr<2200",player);
            assertTrue(band.getLong("reached")==expected,"indexed opponent rating band");
            JSONObject aliases=local.players(5,"id","not-a-real-user-string",60,new JSONArray().put(player).toString());
            assertTrue(aliases.getJSONArray("items").length()==1&&aliases.getJSONArray("items").getJSONObject(0).getString("id").equals(player),"nickname filter");
            result.putString("stream","\nPASS SQLite identity/correction/rollback/dataset reset/account and rating filters; production sync: "+second+"; pool: "+counts+"\n");
            local.close();finish(Activity.RESULT_OK,result);
        }catch(Throwable e){result.putString("stream","\nFAIL "+android.util.Log.getStackTraceString(e));finish(Activity.RESULT_CANCELED,result);}
    }
}
