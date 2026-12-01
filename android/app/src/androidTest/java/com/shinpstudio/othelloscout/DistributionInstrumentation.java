package com.shinpstudio.othelloscout;

import android.app.Instrumentation;
import android.app.Activity;
import android.os.Bundle;
import android.database.sqlite.SQLiteDatabase;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;

public final class DistributionInstrumentation extends Instrumentation {
    @Override public void onCreate(Bundle arguments){super.onCreate(arguments);start();}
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
    @Override public void onStart(){
        Bundle result=new Bundle();
        try{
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
            }finally{fixture.delete();}
            local.sync(s->{});
            JSONObject first=local.info();long games=first.getLong("games"),files=first.getLong("files");
            assertTrue(games>0&&files>0,"production data empty");
            local.sync(s->{});
            JSONObject second=local.info();
            assertTrue(second.getLong("files")==files&&second.getLong("games")==games,"duplicate sync");
            JSONObject counts=new JSONObject(local.pool(5,"","all"));
            assertTrue(counts.getLong("matching")>=counts.getLong("total"),"branch statistics");
            result.putString("stream","\nPASS SQLite identity/correction/rollback; production sync: "+second+"; pool: "+counts+"\n");
            local.close();finish(Activity.RESULT_OK,result);
        }catch(Throwable e){result.putString("stream","\nFAIL "+android.util.Log.getStackTraceString(e));finish(Activity.RESULT_CANCELED,result);}
    }
}
