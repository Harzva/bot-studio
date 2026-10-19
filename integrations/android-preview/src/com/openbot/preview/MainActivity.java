package com.openbot.preview;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceError;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.net.http.SslError;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.Locale;

/**
 * Small, debug-only native entry point for the OpenBot Hub preview.
 *
 * The native part owns connection and navigation policy. The Hub continues to
 * own authentication and the actual product UI once a user explicitly connects.
 */
public final class MainActivity extends Activity {
    private static final String DEFAULT_HUB_URL = "http://127.0.0.1:14828";
    private static final String PREFS = "openbot.preview";
    private static final String PREF_HUB_URL = "hub_url";
    private static final String TAG_BASE_PADDING = "openbot.basePadding";

    private static final int BG = Color.rgb(16, 18, 21);
    private static final int SURFACE = Color.rgb(28, 31, 36);
    private static final int SURFACE_EDGE = Color.rgb(57, 62, 72);
    private static final int PRIMARY = Color.rgb(7, 91, 255);
    private static final int TEXT = Color.rgb(245, 247, 250);
    private static final int MUTED = Color.rgb(164, 169, 180);
    private static final int ERROR = Color.rgb(255, 145, 126);

    private FrameLayout root;
    private LinearLayout connectionPage;
    private EditText hubUrlInput;
    private TextView connectionStatus;
    private Button connectButton;
    private ProgressBar progress;
    private WebView webView;
    private Uri currentHub;
    private boolean webViewVisible;
    private boolean activityDestroyed;
    private int baseLeft;
    private int baseTop;
    private int baseRight;
    private int baseBottom;

    // Keep the field platform-neutral so API 26-32 can load this Activity.
    // The callback class is resolved only inside the API 33+ branch below.
    private Object backCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        configureWindow();
        buildConnectionPage();
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = new android.window.OnBackInvokedCallback() {
                @Override
                public void onBackInvoked() {
                    handleBack();
                }
            };
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    (android.window.OnBackInvokedCallback) backCallback);
        }
    }

    private void configureWindow() {
        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        }
        if (Build.VERSION.SDK_INT >= 28) {
            window.setNavigationBarDividerColor(BG);
        }
        window.getDecorView().setSystemUiVisibility(0);
    }

    private void buildConnectionPage() {
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        baseLeft = dp(20);
        baseTop = dp(18);
        baseRight = dp(20);
        baseBottom = dp(20);
        root.setPadding(baseLeft, baseTop, baseRight, baseBottom);
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View view, WindowInsets insets) {
                int left;
                int top;
                int right;
                int bottom;
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                    Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    left = bars.left;
                    top = bars.top;
                    right = bars.right;
                    bottom = Math.max(bars.bottom, ime.bottom);
                } else {
                    left = insets.getSystemWindowInsetLeft();
                    top = insets.getSystemWindowInsetTop();
                    right = insets.getSystemWindowInsetRight();
                    bottom = insets.getSystemWindowInsetBottom();
                }
                view.setPadding(baseLeft + left, baseTop + top, baseRight + right, baseBottom + bottom);
                return insets;
            }
        });

        connectionPage = new LinearLayout(this);
        connectionPage.setOrientation(LinearLayout.VERTICAL);
        connectionPage.setGravity(Gravity.CENTER_HORIZONTAL);

        ScrollView scroller = new ScrollView(this);
        scroller.setFillViewport(true);
        scroller.setBackgroundColor(BG);
        scroller.addView(connectionPage, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(scroller, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        SpaceSpacer topSpace = new SpaceSpacer(this, 26);
        connectionPage.addView(topSpace, fixedHeight(topSpace.heightDp));

        ImageView mark = new ImageView(this);
        mark.setImageResource(com.openbot.preview.R.drawable.openbot_mark);
        mark.setContentDescription("OpenBot");
        mark.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        connectionPage.addView(mark, new LinearLayout.LayoutParams(dp(92), dp(56)));

        TextView title = text("OpenBot", 30, TEXT);
        title.setTypeface(android.graphics.Typeface.create("sans-serif", android.graphics.Typeface.BOLD));
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleParams = wrap();
        titleParams.topMargin = dp(18);
        connectionPage.addView(title, titleParams);

        TextView subtitle = text("连接一个 Hub，继续使用你的机器人", 15, MUTED);
        subtitle.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subtitleParams = wrap();
        subtitleParams.topMargin = dp(7);
        connectionPage.addView(subtitle, subtitleParams);

        SpaceSpacer formSpace = new SpaceSpacer(this, 42);
        connectionPage.addView(formSpace, fixedHeight(formSpace.heightDp));

        TextView label = text("Hub 地址", 13, MUTED);
        LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        labelParams.leftMargin = dp(2);
        labelParams.rightMargin = dp(2);
        connectionPage.addView(label, labelParams);

        hubUrlInput = new EditText(this);
        hubUrlInput.setSingleLine(true);
        hubUrlInput.setTextSize(16);
        hubUrlInput.setTextColor(TEXT);
        hubUrlInput.setHintTextColor(Color.rgb(111, 117, 128));
        hubUrlInput.setHint(DEFAULT_HUB_URL);
        hubUrlInput.setContentDescription("Hub 地址");
        hubUrlInput.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        hubUrlInput.setImeOptions(EditorInfo.IME_ACTION_DONE);
        hubUrlInput.setPadding(dp(15), 0, dp(15), 0);
        hubUrlInput.setSelectAllOnFocus(false);
        hubUrlInput.setBackground(fieldBackground(false));
        String saved = getPreferences(Context.MODE_PRIVATE).getString(PREF_HUB_URL, "");
        if (!saved.isEmpty()) {
            try {
                hubUrlInput.setText(validateHubUri(saved).toString());
            } catch (IllegalArgumentException ignored) {
                // A stale value must not prevent the user from reaching the connection page.
                hubUrlInput.setText(DEFAULT_HUB_URL);
            }
        } else {
            hubUrlInput.setText(DEFAULT_HUB_URL);
        }
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(54));
        inputParams.topMargin = dp(9);
        connectionPage.addView(hubUrlInput, inputParams);

        connectButton = new Button(this);
        connectButton.setText("连接 Hub");
        connectButton.setContentDescription("连接 Hub");
        connectButton.setTextSize(16);
        connectButton.setTextColor(Color.WHITE);
        connectButton.setAllCaps(false);
        connectButton.setMinHeight(0);
        connectButton.setMinWidth(0);
        connectButton.setPadding(dp(18), 0, dp(18), 0);
        connectButton.setBackground(buttonBackground());
        if (Build.VERSION.SDK_INT >= 21) {
            connectButton.setStateListAnimator(null);
        }
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        buttonParams.topMargin = dp(16);
        connectionPage.addView(connectButton, buttonParams);
        connectButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                connectToHub();
            }
        });
        hubUrlInput.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView view, int actionId, android.view.KeyEvent event) {
                if (actionId == EditorInfo.IME_ACTION_DONE) {
                    connectToHub();
                    return true;
                }
                return false;
            }
        });

        connectionStatus = text("本机调试可使用 127.0.0.1；远程 Hub 请使用 HTTPS", 13, MUTED);
        connectionStatus.setGravity(Gravity.CENTER);
        connectionStatus.setPadding(dp(4), 0, dp(4), 0);
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        statusParams.topMargin = dp(16);
        connectionPage.addView(connectionStatus, statusParams);

        TextView build = text("预览版 · 0.9.2-dev.2", 12, Color.rgb(111, 117, 128));
        build.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams buildParams = wrap();
        buildParams.topMargin = dp(28);
        connectionPage.addView(build, buildParams);

        setContentView(root);
        root.requestApplyInsets();
    }

    private void connectToHub() {
        String raw = hubUrlInput == null ? "" : hubUrlInput.getText().toString();
        final Uri hub;
        try {
            hub = validateHubUri(raw);
        } catch (IllegalArgumentException error) {
            showConnectionError(error.getMessage());
            hubUrlInput.requestFocus();
            return;
        }
        hubUrlInput.setText(hub.toString());
        hubUrlInput.setSelection(hubUrlInput.length());
        InputMethodManager inputMethod = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (inputMethod != null && hubUrlInput.getWindowToken() != null) {
            inputMethod.hideSoftInputFromWindow(hubUrlInput.getWindowToken(), 0);
        }
        hubUrlInput.clearFocus();
        connectionStatus.setText("正在连接…");
        connectionStatus.setTextColor(MUTED);
        connectButton.setEnabled(false);
        progress = new ProgressBar(this);
        progress.setIndeterminate(true);
        FrameLayout.LayoutParams progressParams = new FrameLayout.LayoutParams(dp(28), dp(28), Gravity.CENTER);
        root.addView(progress, progressParams);

        final SharedPreferences prefs = getPreferences(Context.MODE_PRIVATE);
        String previous = prefs.getString(PREF_HUB_URL, "");
        boolean originChanged = !previous.isEmpty() && !sameOrigin(hub, Uri.parse(previous));
        prefs.edit().putString(PREF_HUB_URL, hub.toString()).apply();
        currentHub = hub;
        Runnable load = new Runnable() {
            @Override
            public void run() {
                if (activityDestroyed) {
                    return;
                }
                ensureWebView();
                if (progress != null) {
                    root.removeView(progress);
                    progress = null;
                }
                connectButton.setEnabled(true);
                webViewVisible = true;
                connectionPage.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                webView.onResume();
                webView.requestFocus(View.FOCUS_DOWN);
                webView.loadUrl(hub.toString());
            }
        };
        if (originChanged) {
            disposeWebView();
            clearWebSession(load);
        } else {
            load.run();
        }
    }

    private void ensureWebView() {
        if (webView != null) {
            return;
        }
        webView = new WebView(this);
        webView.setVisibility(View.GONE);
        webView.setBackgroundColor(BG);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        if (Build.VERSION.SDK_INT >= 21) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        }
        CookieManager.getInstance().setAcceptCookie(true);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
                && Build.VERSION.SDK_INT >= 19) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new HubWebViewClient());
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void clearWebSession(final Runnable after) {
        CookieManager cookies = CookieManager.getInstance();
        WebStorage.getInstance().deleteAllData();
        if (Build.VERSION.SDK_INT >= 21) {
            cookies.removeAllCookies(new android.webkit.ValueCallback<Boolean>() {
                @Override
                public void onReceiveValue(Boolean value) {
                    cookies.flush();
                    after.run();
                }
            });
        } else {
            cookies.removeAllCookie();
            after.run();
        }
    }

    private void disposeWebView() {
        webViewVisible = false;
        if (webView == null) {
            return;
        }
        webView.stopLoading();
        webView.clearHistory();
        webView.onPause();
        webView.setWebChromeClient(null);
        webView.setWebViewClient(null);
        ViewGroup parent = (ViewGroup) webView.getParent();
        if (parent != null) {
            parent.removeView(webView);
        }
        webView.destroy();
        webView = null;
    }

    private void showConnectionPage(String message) {
        webViewVisible = false;
        if (webView != null) {
            webView.onPause();
            webView.setVisibility(View.GONE);
        }
        if (connectionPage != null) {
            connectionPage.setVisibility(View.VISIBLE);
        }
        if (message != null && connectionStatus != null) {
            connectionStatus.setText(message);
            connectionStatus.setTextColor(ERROR);
        }
        if (connectButton != null) {
            connectButton.setEnabled(true);
        }
    }

    private void showConnectionError(String message) {
        if (connectionStatus != null) {
            connectionStatus.setText(message == null || message.isEmpty() ? "无法连接，请检查地址后重试" : message);
            connectionStatus.setTextColor(ERROR);
        }
        if (connectButton != null) {
            connectButton.setEnabled(true);
        }
    }

    private void handleBack() {
        if (webView != null && webViewVisible) {
            if (webView.canGoBack()) {
                webView.goBack();
            } else {
                showConnectionPage(null);
            }
            return;
        }
        finish();
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null && webViewVisible) {
            webView.onPause();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null && webViewVisible) {
            webView.onResume();
        }
    }

    @Override
    protected void onDestroy() {
        activityDestroyed = true;
        if (Build.VERSION.SDK_INT >= 33) {
            if (backCallback != null) {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                        (android.window.OnBackInvokedCallback) backCallback);
                backCallback = null;
            }
        }
        disposeWebView();
        super.onDestroy();
    }

    private final class HubWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) {
                return false;
            }
            return handleNavigation(request.getUrl());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return handleNavigation(Uri.parse(url));
        }

        private boolean handleNavigation(Uri target) {
            if (currentHub != null && sameOrigin(currentHub, target)
                    && target.getUserInfo() == null) {
                return false;
            }
            showConnectionPage("已拦截外部链接，请返回连接页。\n仅允许当前 Hub 同源页面");
            Toast.makeText(MainActivity.this, "已拦截外部链接", Toast.LENGTH_SHORT).show();
            return true;
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
            showConnectionPage(sslFailureMessage(error));
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) {
                showConnectionPage(networkFailureMessage(request.getUrl()));
            }
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            showConnectionPage(networkFailureMessage(currentHub));
        }
    }

    private static String sslFailureMessage(SslError error) {
        if (error == null) {
            return "HTTPS 证书验证失败，连接已停止。请检查 Hub 地址和证书后重试。";
        }
        switch (error.getPrimaryError()) {
            case SslError.SSL_UNTRUSTED:
                return "HTTPS 证书不受信任。请在手机上安装并信任 Mac 导出的 CA 后重试。";
            case SslError.SSL_IDMISMATCH:
                return "HTTPS 地址与证书不匹配。请使用 Mac 显示的完整 HTTPS 地址后重试。";
            case SslError.SSL_DATE_INVALID:
            case SslError.SSL_EXPIRED:
            case SslError.SSL_NOTYETVALID:
                return "HTTPS 证书日期无效。请校准手机时间或更新证书后重试。";
            default:
                return "HTTPS 证书验证失败，连接已停止。请检查 Hub 地址和证书后重试。";
        }
    }

    private static String networkFailureMessage(Uri target) {
        if (target != null && isLoopback(target.getHost())) {
            return "USB 调试连接失败。请确认 ADB reverse 和 Mac Hub 仍在运行，再点「连接 Hub」。";
        }
        return "Hub 暂时无法访问。请确认手机与 Hub 网络可达、Hub 仍在运行，再点「连接 Hub」。";
    }

    private static Uri validateHubUri(String raw) {
        String candidate = raw == null ? "" : raw.trim();
        if (candidate.isEmpty()) {
            throw new IllegalArgumentException("请输入 Hub 地址");
        }
        final Uri uri;
        try {
            uri = Uri.parse(candidate).normalizeScheme();
        } catch (RuntimeException error) {
            throw new IllegalArgumentException("Hub 地址格式不正确");
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        boolean https = "https".equalsIgnoreCase(scheme);
        boolean localHttp = "http".equalsIgnoreCase(scheme) && isLoopback(host);
        if (!https && !localHttp) {
            throw new IllegalArgumentException("仅支持 HTTPS，或本机 127.0.0.1 / localhost");
        }
        if (host == null || host.isEmpty() || uri.getAuthority() == null
                || uri.getAuthority().indexOf('@') >= 0 || uri.getUserInfo() != null) {
            throw new IllegalArgumentException("Hub 地址不能包含账号信息");
        }
        validatePort(uri.getAuthority());
        if (uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("Hub 地址不能包含查询参数或片段");
        }
        String path = uri.getPath();
        if (path != null && !path.isEmpty() && !"/".equals(path)) {
            throw new IllegalArgumentException("Hub 地址必须指向根路径");
        }
        String authority = uri.getAuthority();
        String normalizedScheme = scheme.toLowerCase(Locale.ROOT);
        return new Uri.Builder().scheme(normalizedScheme).encodedAuthority(authority).path("/").build();
    }

    private static boolean isLoopback(String host) {
        if (host == null) {
            return false;
        }
        return "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host);
    }

    private static void validatePort(String authority) {
        int colon = authority.lastIndexOf(':');
        if (colon < 0) {
            return;
        }
        int closingBracket = authority.lastIndexOf(']');
        if (authority.charAt(0) == '[' && closingBracket > colon) {
            // The colon belongs to an IPv6 host. HTTPS validation still applies.
            return;
        }
        String portText = authority.substring(colon + 1);
        if (portText.isEmpty()) {
            throw new IllegalArgumentException("Hub 端口必须是 1 到 65535");
        }
        try {
            int port = Integer.parseInt(portText);
            if (port < 1 || port > 65535) {
                throw new IllegalArgumentException("Hub 端口必须是 1 到 65535");
            }
        } catch (NumberFormatException error) {
            throw new IllegalArgumentException("Hub 端口必须是 1 到 65535");
        }
    }

    private static boolean sameOrigin(Uri left, Uri right) {
        if (left == null || right == null || left.getScheme() == null || right.getScheme() == null
                || left.getHost() == null || right.getHost() == null) {
            return false;
        }
        String leftScheme = left.getScheme().toLowerCase(Locale.ROOT);
        String rightScheme = right.getScheme().toLowerCase(Locale.ROOT);
        if (!leftScheme.equals(rightScheme)
                || !left.getHost().equalsIgnoreCase(right.getHost())) {
            return false;
        }
        return effectivePort(left) == effectivePort(right);
    }

    private static int effectivePort(Uri uri) {
        if (uri.getPort() >= 0) {
            return uri.getPort();
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private TextView text(String value, float sizeSp, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(sizeSp);
        view.setTextColor(color);
        view.setFontFeatureSettings("kern");
        return view;
    }

    private GradientDrawable fieldBackground(boolean focused) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(SURFACE);
        drawable.setCornerRadius(dp(13));
        drawable.setStroke(dp(1), focused ? PRIMARY : SURFACE_EDGE);
        return drawable;
    }

    private GradientDrawable buttonBackground() {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(PRIMARY);
        drawable.setCornerRadius(dp(14));
        return drawable;
    }

    private LinearLayout.LayoutParams wrap() {
        return new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private LinearLayout.LayoutParams fixedHeight(int heightDp) {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(heightDp));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static final class SpaceSpacer extends View {
        final int heightDp;

        SpaceSpacer(Context context, int heightDp) {
            super(context);
            this.heightDp = heightDp;
        }
    }
}
