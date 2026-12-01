using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Scout.Processor;

public sealed record SyncReport(long InputRows, long DuplicateRows, long InvalidRows, long ExcludedRows,
    long ConflictingGames, long OutputRecords, long Files, long RawThrough, long ValidGames, long Bytes);
public sealed record IndexEntry(string Source, string GameId, string Hash, string FileId, int PartOffset,
    int Ordinal, int Deleted, long Sequence);
public sealed record DeltaRecord(string Source, string Id, string Hash, string? PreviousHash, string? Record);

public static class DeltaCodec
{
    public static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
    public static string Sha(byte[] b) => Convert.ToHexStringLower(SHA256.HashData(b));
    public static string Sha(string s) => Sha(Encoding.UTF8.GetBytes(s));
    public static DeltaRecord Create(GameKey key, Game? game, string? previous)
    {
        string? record = game is null ? null : JsonSerializer.Serialize(game, Json);
        return new(key.Source, key.Id, Sha(record ?? ("!" + key.Source + ":" + key.Id)), previous, record);
    }
    public static byte[] Line(DeltaRecord row) => Encoding.UTF8.GetBytes(JsonSerializer.Serialize(row, Json) + "\n");
    public static (string Hash, int Size, List<byte[]> Parts) Split(IEnumerable<DeltaRecord> rows)
    {
        List<byte[]> parts = []; using var part = new MemoryStream(); int lines=0,size=0;
        foreach(var row in rows)
        {
            var bytes=Line(row);
            if(bytes.Length>Converter.PartLimit)throw new InvalidDataException("差分1行が上限を超えています");
            if(part.Length+bytes.Length>Converter.PartLimit || lines==256) { parts.Add(part.ToArray());part.SetLength(0);lines=0; }
            part.Write(bytes);lines++;size+=bytes.Length;
            if(size>Converter.UploadLimit)throw new InvalidDataException("差分ファイルが32 MiBを超えています");
        }
        if(part.Length>0)parts.Add(part.ToArray());
        string chain=new('0',64);
        foreach(var p in parts)chain=Sha(chain+":"+Sha(p));
        return (chain,size,parts);
    }
}

// All durable synchronization state lives in the distribution database. No local index, cursor, or credentials are saved.
public sealed class ScoutSync : IDisposable
{
    public const string Production = "https://othello-scout-api.othello-scout-collector.workers.dev";
    private readonly HttpClient client;
    private readonly CancellationToken ct;
    private const string D="/api/distribution";
    public ScoutSync(string password, CancellationToken cancellation, string endpoint=Production)
    {
        var uri=new Uri(endpoint);
        if(uri.Scheme!="https" && !uri.IsLoopback)throw new ArgumentException("HTTPSが必要です");
        client=new HttpClient(new HttpClientHandler { AutomaticDecompression=DecompressionMethods.All, AllowAutoRedirect=false })
        { BaseAddress=uri, Timeout=TimeSpan.FromSeconds(40) };
        client.DefaultRequestHeaders.Authorization=new AuthenticationHeaderValue("Bearer",password);
        client.DefaultRequestHeaders.Add("X-Scout-Request","admin");
        ct=cancellation;
    }
    private async Task<HttpResponseMessage> Request(string path,HttpMethod? method=null,object? body=null,byte[]? bytes=null)
    {
        for(int attempt=0;;attempt++)
        {
            using var req=new HttpRequestMessage(method??HttpMethod.Get,path);
            if(body!=null)req.Content=new StringContent(JsonSerializer.Serialize(body,DeltaCodec.Json),Encoding.UTF8,"application/json");
            if(bytes!=null){req.Content=new ByteArrayContent(bytes);req.Content.Headers.ContentType=new("application/x-ndjson");req.Headers.Add("X-Part-SHA256",DeltaCodec.Sha(bytes));}
            HttpResponseMessage res;
            try { res=await client.SendAsync(req,HttpCompletionOption.ResponseHeadersRead,ct); }
            catch(Exception e) when(e is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested && attempt<3)
            { await Task.Delay(1000*(attempt+1),ct);continue; }
            if(res.IsSuccessStatusCode)return res;
            using(res)
            {
                if(((int)res.StatusCode==429 || (int)res.StatusCode>=500)&&attempt<3){await Task.Delay(2000*(attempt+1),ct);continue;}
                throw new InvalidOperationException("サーバー HTTP "+(int)res.StatusCode+" "+await res.Content.ReadAsStringAsync(ct));
            }
        }
    }
    private async Task<JsonElement> Json(string path,HttpMethod? method=null,object? body=null,byte[]? bytes=null)
    {
        using var res=await Request(path,method,body,bytes);
        using var doc=JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct));return doc.RootElement.Clone();
    }
    private static long N(JsonElement j,string key)=>j.GetProperty(key).GetInt64();
    private static string S(JsonElement j,string key)=>j.GetProperty(key).GetString()!;
    private sealed record Candidate(Game? Game,bool Conflict);
    public async Task<SyncReport> Run(IProgress<string>? progress=null,int maxRows=20000)
    {
        long rows=0,dupes=0,invalid=0,excluded=0,conflicts=0,outRecords=0,files=0,bytes=0;
        var state=await Json(D+"/status");
        string dataset=S(state,"dataset");long from=N(state,"rawThrough"),initial=from;
        // Pin the head for this run; active uploads pin their own original raw range across restarts.
        using var headRes=await Request("/api/raw/export?after="+from+"&limit=1");
        long head=long.Parse(headRes.Headers.GetValues("X-Export-Head").Single());headRes.Dispose();
        long target=Math.Min(head,initial+maxRows);
        while(from<target || state.GetProperty("active").ValueKind==JsonValueKind.Object)
        {
            ct.ThrowIfCancellationRequested();
            state=await Json(D+"/status");
            if(S(state,"dataset")!=dataset)throw new InvalidOperationException("データセットが変更されました");
            from=N(state,"rawThrough");
            var active=state.GetProperty("active");
            long through=active.ValueKind==JsonValueKind.Object?N(active,"raw_through"):Math.Min(target,from+5000);
            if(through<=from)break;
            var candidates=new Dictionary<GameKey,Candidate>();
            long cursor=from;
            while(cursor<through)
            {
                using var res=await Request($"/api/raw/export?after={cursor}&head={through}&limit=50");
                long next=long.Parse(res.Headers.GetValues("X-Next-After").Single());
                using var reader=new StreamReader(await res.Content.ReadAsStreamAsync(ct),new UTF8Encoding(false,true));
                string? line;
                while((line=await reader.ReadLineAsync(ct))!=null)
                {
                    if(string.IsNullOrWhiteSpace(line))continue;
                    rows++;
                    try
                    {
                        using var doc=JsonDocument.Parse(line);var game=GameReader.Read(doc.RootElement);
                        if(candidates.TryGetValue(game.Key,out var previous))
                        {
                            dupes++;
                            if(previous.Conflict)continue;
                            if(GameReader.TryMerge(previous.Game!,game,out var merged))candidates[game.Key]=new(merged,false);
                            else{candidates[game.Key]=new(null,true);conflicts++;}
                        }
                        else candidates.Add(game.Key,new(game,false));
                    }
                    catch(ExcludedGameException){excluded++;}
                    catch(Exception e) when(e is InvalidGameException or JsonException){invalid++;}
                }
                if(next<=cursor)throw new InvalidDataException("生棋譜カーソルが進みません");
                cursor=next;
                if(rows%250==0 || cursor==through)progress?.Report($"生棋譜 {rows:N0} 件検証済み（{cursor:N0}/{target:N0}）");
            }
            // Only request the portion of the cloud index relevant to this raw batch.
            var index=new Dictionary<GameKey,IndexEntry>();
            foreach(var keys in candidates.Keys.Chunk(256))
            {
                var result=await Json(D+"/lookup",HttpMethod.Post,new { dataset, keys=keys.Select(k=>new[]{k.Source,k.Id}) });
                foreach(var row in result.EnumerateArray())
                {
                    var entry=row.Deserialize<IndexEntry>(DeltaCodec.Json)!;
                    index.Add(new(entry.Source,entry.GameId),entry);
                }
            }
            List<DeltaRecord> changes=[];
            foreach(var (key,candidate) in candidates.OrderBy(x=>x.Key.Source,StringComparer.Ordinal).ThenBy(x=>x.Key.Id,StringComparer.Ordinal))
            {
                index.TryGetValue(key,out var old);
                if(old!=null)dupes++;
                if(old?.Deleted==1)continue; // A conflicting identity remains quarantined.
                var row=DeltaCodec.Create(key,candidate.Game,old?.Hash);
                if(old?.Hash==row.Hash)continue;
                if(old!=null && !candidate.Conflict)
                {
                    var existing=await Json(D+"/record?source="+Uri.EscapeDataString(key.Source)+"&id="+Uri.EscapeDataString(key.Id));
                    if(S(existing,"hash")!=old.Hash)throw new InvalidOperationException("他のPCによって更新されました。再実行してください");
                    string oldRecord=S(existing,"record");
                    if(DeltaCodec.Sha(oldRecord)!=old.Hash)throw new InvalidDataException("既存棋譜ハッシュが一致しません");
                    using var doc=JsonDocument.Parse(oldRecord);
                    var game=GameReader.Read(doc.RootElement);
                    if(GameReader.TryMerge(game,candidate.Game!,out var merged))row=DeltaCodec.Create(key,merged,old.Hash);
                    else{row=DeltaCodec.Create(key,null,old.Hash);conflicts++;}
                }
                if(old?.Hash!=row.Hash)changes.Add(row);
            }
            if(changes.Count==0)
                await Json(D+"/checkpoint",HttpMethod.Post,new {dataset,from,through});
            else
            {
                var data=DeltaCodec.Split(changes);
                var upload=await Json(D+"/uploads",HttpMethod.Post,new {dataset,from,through,hash=data.Hash,size=data.Size});
                string id=S(upload,"id"),path=D+"/uploads/"+id;
                long offset=0,received=N(upload,"received");
                foreach(var part in data.Parts)
                {
                    if(offset+part.Length>received)
                    {
                        if(offset<received)throw new InvalidDataException("再開位置が分割境界と異なります");
                        await Json(path+"/part?offset="+offset,HttpMethod.Put,bytes:part);
                    }
                    offset+=part.Length;
                    progress?.Report($"差分 {offset:N0}/{data.Size:N0} B 登録済み");
                }
                var published=await Json(path+"/publish",HttpMethod.Post);
                if(S(published,"state")!="published"||S(published,"hash")!=data.Hash)throw new InvalidDataException("公開結果が一致しません");
                outRecords+=changes.Count;files++;bytes+=data.Size;
            }
            from=through;
            state=await Json(D+"/status");
            progress?.Report($"{from:N0} 番まで整理済み ／ 有効 {N(state,"validCount"):N0} 局");
        }
        state=await Json(D+"/status");
        return new(rows,dupes,invalid,excluded,conflicts,outRecords,files,N(state,"rawThrough"),N(state,"validCount"),bytes);
    }
    public void Dispose()=>client.Dispose();
}
