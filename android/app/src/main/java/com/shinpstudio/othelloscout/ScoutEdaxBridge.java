package com.shinpstudio.othelloscout;

import android.content.Context;
import android.webkit.WebView;
import com.example.othello.analysis.edax.NativeEdax;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONObject;

final class ScoutEdaxBridge {
    private final Context context;
    private final WebView web;
    private final String identity;
    private final NativeEdax engine = new NativeEdax();
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(4));
    private static final AtomicLong SEQUENCE = new AtomicLong();
    private final Object lock = new Object();
    private long activeId;
    private volatile boolean closed;

    ScoutEdaxBridge(Context context, WebView web) {
        this.context = context.getApplicationContext();
        this.web = web;
        String id = "";
        if (NativeEdax.available()) {
            try (InputStream in = context.getAssets().open("edax/identity.txt")) {
                byte[] bytes = new byte[80];
                int n = in.read(bytes);
                if (n > 0) {
                    String value = new String(bytes, 0, n, StandardCharsets.US_ASCII).trim();
                    if (value.matches("[0-9a-f]{64}")) id = value;
                }
            } catch (IOException ignored) {}
        }
        identity = id;
    }
    String identity() { return identity; }

    void analyze(int token, String board, int side, int level, int time, int threads, String book) {
        if (closed) return;
        if (identity.isEmpty() || board == null || !board.matches("[BW.]{64}") || (side != 1 && side != -1)
            || level < 1 || level > 18 || time < 500 || time > 10000 || time % 500 != 0
            || threads < 1 || threads > 8 || !("none".equals(book) || "depth40".equals(book) || "tiger".equals(book))) {
            fail(token, "Edaxまたは解析設定が利用できません"); return;
        }
        try {
            executor.execute(() -> run(token, board, side, level, time, threads, book));
        } catch (RejectedExecutionException e) { fail(token, "解析待ちが多いため、完了後に再試行してください"); }
    }
    private File asset(String name) throws IOException {
        File dir = new File(context.getFilesDir(), "scout-edax/" + identity);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Edax data directory");
        File dest = new File(dir, name);
        if (dest.isFile() && dest.length() > 0) return dest;
        File tmp = new File(dir, name + ".tmp");
        try (InputStream in = context.getAssets().open("edax/" + name);
             OutputStream out = new FileOutputStream(tmp)) {
            byte[] buffer = new byte[65536]; int n;
            while ((n = in.read(buffer)) != -1) {
                if (closed) throw new IOException("Cancelled");
                out.write(buffer, 0, n);
            }
        }
        if (!tmp.renameTo(dest)) throw new IOException("Edax asset rename");
        return dest;
    }
    private void run(int token, String board, int side, int level, int time, int threads, String book) {
        if (closed) return;
        final long id = SEQUENCE.incrementAndGet();
        try {
            long black = 0, white = 0;
            for (int i = 0; i < 64; i++) {
                if (board.charAt(i) == 'B') black |= 1L << i;
                if (board.charAt(i) == 'W') white |= 1L << i;
            }
            File eval = asset("eval.dat");
            File opening = "none".equals(book) ? null : asset(book + ".book");
            synchronized (lock) { if (closed) return; activeId = id; }
            int[] values = engine.nativeAnalyze(side == 1 ? black : white, side == 1 ? white : black,
                side == 1 ? 0 : 1, level, time, threads, eval.getAbsolutePath(),
                opening == null ? null : opening.getAbsolutePath(), id);
            if (values == null || values.length % 5 != 0 || values.length > 165) throw new IllegalStateException("Invalid Edax response");
            JSONArray moves = new JSONArray();
            for (int i = 0; i < values.length; i += 5) {
                JSONArray row = new JSONArray();
                for (int j = 0; j < 5; j++) row.put(values[i + j]);
                moves.put(row);
            }
            send(token, new JSONObject().put("moves", moves));
        } catch (Exception | LinkageError e) {
            fail(token, "Edax解析失敗: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
        } finally {
            synchronized (lock) { if (activeId == id) activeId = 0; }
        }
    }
    private void fail(int token, String message) {
        try { send(token, new JSONObject().put("error", message)); } catch (Exception ignored) {}
    }
    private void send(int token, JSONObject payload) {
        if (closed) return;
        web.post(() -> {
            if (!closed) web.evaluateJavascript("window.scoutReceiveAnalysis && window.scoutReceiveAnalysis(" + token + "," + payload.toString() + ")", null);
        });
    }
    void close() {
        closed = true;
        synchronized (lock) { if (activeId != 0) engine.nativeCancel(activeId); }
        executor.shutdownNow();
    }
}
