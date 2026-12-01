package com.shinpstudio.othelloscout;

import android.app.Activity;
import android.app.AlertDialog;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

public final class MainActivity extends Activity {
    private static final String HOST = "scout.android.invalid";
    private static final String HOME = "https://" + HOST + "/index.html";
    private static final int PICK = 10, SAVE = 11, LIMIT = 8 * 1024 * 1024;
    private WebView web;
    private ValueCallback<Uri[]> picker;
    private byte[] pendingExport;
    private boolean backPending;
    private AlertDialog exitDialog;
    private ScoutEdaxBridge edax;
    private DistributionStore distribution;
    private OnBackInvokedCallback backCallback;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.setBackgroundColor(0xff101815);
        // Inset the native parent, not the WebView's content padding:
        // fixed-position HTML and the viewport must never cover the status bar.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xff101815);
        root.addView(web, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_FULLSCREEN);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.show(WindowInsets.Type.systemBars());
                controller.setSystemBarsAppearance(0,
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                    WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                int safe = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout();
                android.graphics.Insets bars = insets.getInsetsIgnoringVisibility(safe);
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
                return WindowInsets.CONSUMED;
            });
        } else {
            getWindow().setStatusBarColor(0xff101815);
            getWindow().setNavigationBarColor(0xff101815);
        }
        setContentView(root);
        root.requestApplyInsets();
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        edax = new ScoutEdaxBridge(this, web);
        distribution = DistributionStore.get(getApplicationContext());
        web.addJavascriptInterface(new ExportBridge(), "ScoutAndroid");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (HOME.equals(uri.toString())) return false;
                if (req.isForMainFrame() && "https".equals(uri.getScheme()) && "questgames.net".equals(uri.getHost())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception e) { toast("ブラウザを開けません"); }
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (!"https".equals(uri.getScheme()) || !HOST.equals(uri.getHost()) || uri.getPort() != -1 || !"GET".equals(req.getMethod())) return error(403, "Blocked");
                if (HOME.equals(uri.toString())) {
                    try {
                        Map<String,String> h = new HashMap<>();
                        h.put("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob: 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'");
                        h.put("Cache-Control", "no-store");
                        return new WebResourceResponse("text/html", "UTF-8", 200, "OK", h, getAssets().open("index.html"));
                    } catch (IOException e) { return error(500, "Missing app asset"); }
                }
                return quest(uri);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (picker != null) picker.onReceiveValue(null);
                picker = cb;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("application/json");
                try { startActivityForResult(i, PICK); } catch (Exception e) { picker = null; cb.onReceiveValue(null); toast("ファイルを開けません"); }
                return true;
            }
        });
        web.loadUrl(HOME);
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::handleScoutBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        }
    }

    @Override public void onBackPressed() {
        handleScoutBack();
    }

    private void handleScoutBack() {
        if (web == null || backPending || isFinishing() || isDestroyed() || (exitDialog != null && exitDialog.isShowing())) return;
        backPending = true;
        web.evaluateJavascript("typeof window.scoutNavigateBack === 'function' ? window.scoutNavigateBack() : null", result -> {
            backPending = false;
            if (isFinishing() || isDestroyed()) return;
            if ("true".equals(result)) return;
            if (!"false".equals(result)) { toast("画面を読み込み中です"); return; }
            exitDialog = new AlertDialog.Builder(this)
                .setMessage("Othello Scoutを終了しますか？")
                .setNegativeButton("キャンセル", null)
                .setPositiveButton("終了", (dialog, which) -> finish())
                .create();
            exitDialog.show();
        });
    }

    private WebResourceResponse quest(Uri uri) {
        List<String> p = uri.getPathSegments();
        if (uri.getQuery() != null || uri.getFragment() != null || p.size() < 3 || !"quest-api".equals(p.get(0))) return error(404, "Not found");
        boolean history = p.size() == 4 && "games".equals(p.get(1)) && ("reversi".equals(p.get(2)) || "reversi1".equals(p.get(2)));
        boolean game = p.size() == 3 && "game".equals(p.get(1));
        if (!history && !game) return error(403, "Blocked");
        String leaf = p.get(p.size()-1);
        if (!leaf.endsWith(".json") || leaf.length() > 256 || leaf.length() <= 5 || leaf.contains("/") || leaf.contains("\\") || leaf.contains("..") || leaf.chars().anyMatch(c -> c < 32 || c == 127)) return error(400, "Invalid identifier");
        Uri.Builder target = new Uri.Builder().scheme("https").authority("questgames.net");
        for (int n = 1; n < p.size(); n++) target.appendPath(p.get(n));
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(target.build().toString()).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(12000);
            c.setReadTimeout(15000);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "OthelloScout-Android/0.1");
            int code = c.getResponseCode();
            if (code < 200 || code >= 300) return error(code >= 400 && code <= 599 ? code : 502, "Quest HTTP " + code);
            if (c.getContentLengthLong() > LIMIT) return error(502, "Response too large");
            try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (out.size() + n > LIMIT) return error(502, "Response too large");
                    out.write(buf, 0, n);
                }
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", Collections.singletonMap("Cache-Control", "no-store"), new ByteArrayInputStream(out.toByteArray()));
            }
        } catch (Exception e) { return error(502, "Quest connection failed"); }
        finally { if (c != null) c.disconnect(); }
    }

    private WebResourceResponse error(int code, String msg) {
        String json = "{\"error\":\"" + msg + "\"}";
        return new WebResourceResponse("application/json", "UTF-8", code, "Request failed", Collections.singletonMap("Cache-Control", "no-store"), new ByteArrayInputStream(json.getBytes(StandardCharsets.UTF_8)));
    }

    private void distributionEvent(String message, boolean done) {
        runOnUiThread(() -> {
            if (web != null && !isDestroyed()) web.evaluateJavascript("window.scoutDistributionEvent("+org.json.JSONObject.quote(message)+","+done+")",null);
        });
    }
    public final class ExportBridge {
        @JavascriptInterface public boolean syncDistribution() { return distribution.start(m -> distributionEvent(m,false), () -> distributionEvent("",true)); }
        @JavascriptInterface public String distributionInfo() { try { return distribution.info().toString(); } catch(Exception e) { return "{}"; } }
        @JavascriptInterface public String distributionPool(int mode,String prefix,String band) { try { return distribution.pool(mode,prefix,band); } catch(Exception e) { return "{}"; } }
        @JavascriptInterface public String distributionAccountPool(int mode,String id,String color,String band,int days,String prefix) { try { return distribution.accountPool(mode,id.toLowerCase(java.util.Locale.ROOT),color,band,days,prefix); } catch(Exception e) { return "{}"; } }
        @JavascriptInterface public String distributionAccount(int mode,String id,int limit) { try { return distribution.account(mode,id.toLowerCase(java.util.Locale.ROOT),limit).toString(); } catch(Exception e) { return "[]"; } }
        @JavascriptInterface public String distributionPlayers(int mode,String sort,String search,int limit,String nicknameIds) { try { return distribution.players(mode,sort,search,limit,nicknameIds).toString(); } catch(Exception e) { return "{}"; } }
        @JavascriptInterface public String engineIdentity() { return edax == null ? "" : edax.identity(); }
        @JavascriptInterface public void analyze(int token, String board, int side, int level, int time, int threads, String book) {
            if (edax != null) edax.analyze(token, board, side, level, time, threads, book);
        }
        @JavascriptInterface public void save(String text, String name) {
            if (text == null || text.length() > LIMIT) { runOnUiThread(() -> toast("出力が大きすぎます")); return; }
            String mime;
            switch (name == null ? "" : name) {
                case "quest-games.json": mime = "application/json"; break;
                case "quest-games.csv": mime = "text/csv"; break;
                case "quest-analysis.txt": mime = "text/plain"; break;
                default: return;
            }
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > LIMIT) { runOnUiThread(() -> toast("出力が大きすぎます")); return; }
            runOnUiThread(() -> {
                if (pendingExport != null) return;
                pendingExport = bytes;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name);
                try { startActivityForResult(i, SAVE); } catch (Exception e) { pendingExport = null; toast("保存先を開けません"); }
            });
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK && picker != null) {
            ValueCallback<Uri[]> cb = picker; picker = null;
            cb.onReceiveValue(result == RESULT_OK && data != null && data.getData() != null ? new Uri[]{data.getData()} : null);
        } else if (request == SAVE) {
            byte[] bytes = pendingExport; pendingExport = null;
            if (result != RESULT_OK || data == null || data.getData() == null || bytes == null) return;
            Uri dest = data.getData();
            new Thread(() -> {
                try (OutputStream out = getContentResolver().openOutputStream(dest, "wt")) {
                    if (out == null) throw new IOException();
                    out.write(bytes);
                    runOnUiThread(() -> toast("保存しました"));
                } catch (Exception e) { runOnUiThread(() -> toast("保存に失敗しました")); }
            }).start();
        }
    }

    private void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_SHORT).show(); }
    @Override protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        if (exitDialog != null) exitDialog.dismiss();
        if (edax != null) edax.close();
        if (picker != null) { picker.onReceiveValue(null); picker = null; }
        if (web != null) { web.removeJavascriptInterface("ScoutAndroid"); web.destroy(); }
        super.onDestroy();
    }
}
