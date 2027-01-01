package com.gamex.tester;

import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceError;
import android.view.ViewGroup;
import android.util.Log;

public class MainActivity extends Activity {
  private WebView webView;
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    webView = new WebView(this);
    webView.getSettings().setJavaScriptEnabled(true);
    webView.getSettings().setDomStorageEnabled(true);
    webView.setWebViewClient(new WebViewClient() {
      @Override public void onPageFinished(WebView view, String url) {
        Log.i("GameXTest", "GAMEX_PAGE_LOADED " + url);
      }
      @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        Log.e("GameXTest", "WEB_RESOURCE_ERROR " + error.getDescription());
      }
    });
    webView.setWebChromeClient(new WebChromeClient() {
      @Override public boolean onConsoleMessage(android.webkit.ConsoleMessage m) {
        Log.d("GameXWeb", m.message() + " at " + m.sourceId() + ":" + m.lineNumber());
        return true;
      }
    });
    setContentView(webView, new ViewGroup.LayoutParams(-1, -1));
    webView.loadUrl("file:///android_asset/game/index.html");
  }
  @Override protected void onDestroy() {
    if (webView != null) {
      webView.loadUrl("about:blank");
      webView.destroy();
      webView = null;
    }
    super.onDestroy();
  }
}
