package com.example.duanju;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import java.io.IOException;
import android.webkit.*;
import android.widget.*;

public class MainActivity extends Activity {
    private static final String HOST = "duanju.example.com";
    private static final String LOBBY = "https://" + HOST + "/__android/index.html";
    private WebView web;
    private FrameLayout root;
    private View video;
    private WebChromeClient.CustomViewCallback videoCallback;
    private ValueCallback<Uri[]> picker;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        setContentView(root);
        root.setOnApplyWindowInsetsListener((v, i) -> {
            v.setPadding(i.getSystemWindowInsetLeft(), i.getSystemWindowInsetTop(),
                         i.getSystemWindowInsetRight(), i.getSystemWindowInsetBottom());
            return i;
        });
        web = new WebView(this);
        root.addView(web);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!("https://" + HOST).equals(uri.getScheme() + "://" + uri.getAuthority())) return null;
                String path = uri.getPath();
                if (path == null || !path.startsWith("/__android/")) return null;
                String name = path.substring("/__android/".length());
                if (!name.matches("index[.]html|(?:mobile|lobby)[.]css|(?:duo-photo|board-02|board-09)[.]webp")) return null;
                String type = name.endsWith(".html") ? "text/html" : name.endsWith(".css") ? "text/css" : "image/webp";
                try { return new WebResourceResponse(type, name.endsWith(".webp") ? null : "UTF-8", getAssets().open(name)); }
                catch (IOException e) { return null; }
            }
            @Override public void onPageFinished(WebView view, String url) {
                Uri uri = Uri.parse(url);
                if (!HOST.equals(uri.getAuthority()) || !"https".equals(uri.getScheme()) || LOBBY.equals(url)) return;
                view.evaluateJavascript("(function(){if(document.querySelector('#android-edition'))return;" +
                    "let css=document.createElement('link');css.id='android-edition';css.rel='stylesheet';" +
                    "css.href='/__android/mobile.css';document.head.append(css);" +
                    "document.addEventListener('click',e=>{const a=e.target.closest?.('.bottomnav a,.brand,.topnav a');" +
                    "if(a?.getAttribute('href')==='/'){e.preventDefault();e.stopPropagation();location.assign('/__android/index.html')}},true)})()",null);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                Uri uri = request.getUrl();
                if (!"https".equals(uri.getScheme())) return true;
                if (HOST.equals(uri.getHost()) && (uri.getPort() == -1 || uri.getPort() == 443)) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
                catch (ActivityNotFoundException e) { Toast.makeText(MainActivity.this,"无法打开链接",Toast.LENGTH_SHORT).show(); }
                return true;
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) new android.app.AlertDialog.Builder(MainActivity.this)
                    .setMessage("页面加载失败，请检查网络连接。").setPositiveButton("重试",(d,w) -> web.reload())
                    .setNegativeButton("关闭",null).show();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onShowCustomView(View v, CustomViewCallback cb) {
                if (video != null) { cb.onCustomViewHidden(); return; }
                video = v;
                videoCallback = cb;
                root.addView(v);
                web.setVisibility(View.GONE);
                getWindow().getDecorView().setSystemUiVisibility(5894);
            }
            @Override public void onHideCustomView() { closeVideo(); }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (picker != null) picker.onReceiveValue(null);
                picker = cb;
                try { startActivityForResult(params.createIntent(), 1); }
                catch (ActivityNotFoundException e) { picker = null; cb.onReceiveValue(null); }
                return true;
            }
        });
        if (state == null || web.restoreState(state) == null) web.loadUrl(LOBBY);
    }
    private void closeVideo() {
        if (video == null) return;
        root.removeView(video);
        video = null;
        web.setVisibility(View.VISIBLE);
        getWindow().getDecorView().setSystemUiVisibility(0);
        videoCallback.onCustomViewHidden();
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 1 && picker != null) {
            picker.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            picker = null;
        }
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        web.saveState(state);
    }
    @Override public void onBackPressed() {
        if (video != null) closeVideo();
        else if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }
}

