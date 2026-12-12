package site.junhyuk.desklink;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.view.Display;
import android.view.KeyEvent;
import android.view.View;
import android.view.MotionEvent;
import android.view.InputDevice;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.util.Collections;
import org.json.JSONObject;

public final class ViewerActivity extends Activity {
    private static final Uri HOME = Uri.parse("https://desk.junhyuk.site/");
    private static final String URL_TOKEN = "[A-Za-z0-9_-]{43}";
    private static final int DARK = Color.rgb(11, 15, 23);
    private static final int LIGHT = Color.rgb(245, 247, 251);
    private FrameLayout stage;
    private WebView viewer;
    private boolean escapePressed;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback exitFullscreen;
    private String pendingState;
    private boolean dashboard;
    private boolean connected;
    private boolean resumed;
    private WifiManager.WifiLock streamingWifi;
    private String theme = "dark";

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        stage = new FrameLayout(this);
        setContentView(stage);
        stage.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                int base = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout();
                android.graphics.Insets edges = insets.getInsets(base);
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(edges.left, edges.top, edges.right, Math.max(edges.bottom, ime.bottom));
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        showDashboard("");
    }

    private boolean systemLight() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
            != Configuration.UI_MODE_NIGHT_YES;
    }

    private void bars() {
        boolean light = "light".equals(theme) || ("system".equals(theme) && systemLight());
        boolean immersive = connected || fullscreen != null;
        stage.setBackgroundColor(immersive ? DARK : light ? LIGHT : DARK);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller == null) return;
            int appearance = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(light && !immersive ? appearance : 0, appearance);
            controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            if (immersive) controller.hide(WindowInsets.Type.systemBars());
            else controller.show(WindowInsets.Type.systemBars());
        } else {
            int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN |
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            if (immersive) flags |= View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION |
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY;
            else if (light) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            stage.setSystemUiVisibility(flags);
        }
        stage.requestApplyInsets();
    }

    private void openBrowser(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException error) {
            feedback("주소를 열 수 있는 브라우저가 없습니다.");
        }
    }

    private void feedback(String message) {
        if (viewer != null) viewer.evaluateJavascript("window.dispatchEvent(new CustomEvent('desklink:feedback',{detail:" +
            JSONObject.quote(message) + "}))", null);
    }

    private void pushSystemTheme() {
        if (viewer != null) viewer.evaluateJavascript("document.documentElement.dataset.androidScheme='" +
            (systemLight() ? "light" : "dark") + "'", null);
    }

    private void showDashboard(String message) {
        pendingState = null;
        open(HOME, true, message);
    }

    private static boolean sameOrigin(Uri one, Uri two) {
        return one.getScheme().equalsIgnoreCase(two.getScheme()) &&
            one.getEncodedAuthority().equalsIgnoreCase(two.getEncodedAuthority());
    }

    private static boolean allowedPage(Uri origin, Uri url) {
        return sameOrigin(origin, url) && "/".equals(url.getEncodedPath());
    }

    private void direct(String address) {
        if (address == null) return;
        URI url;
        try {
            url = URI.create(address.trim());
            boolean loopback = "127.0.0.1".equals(url.getHost()) || "localhost".equalsIgnoreCase(url.getHost());
            boolean secure = "https".equalsIgnoreCase(url.getScheme());
            if (url.getHost() == null || url.getUserInfo() != null || url.getQuery() != null ||
                url.getFragment() != null || url.getPort() > 65535 || url.getPort() == 0 ||
                !(url.getPath().isEmpty() || url.getPath().equals("/")) ||
                !(secure || (loopback && "http".equalsIgnoreCase(url.getScheme())))) {
                throw new IllegalArgumentException();
            }
        } catch (IllegalArgumentException error) {
            feedback("신뢰하는 HTTPS 호스트 주소를 입력하세요. USB 로컬 연결은 HTTP를 사용할 수 있습니다.");
            return;
        }
        Uri origin = Uri.parse(url.resolve("/").toString());
        if (sameOrigin(HOME, origin)) return;
        pendingState = null;
        getPreferences(MODE_PRIVATE).edit().putString("host", origin.toString()).apply();
        open(origin, false, "");
    }

    private void open(Uri origin, boolean home, String message) {
        closeViewer();
        dashboard = home;
        // An ADB reverse address alone cannot authenticate the app serving the page.
        final boolean nativeBridge = "https".equalsIgnoreCase(origin.getScheme());
        viewer = new WebView(this) {
            private float pendingX;
            private float pendingY;
            private int mouseButtons;
            private boolean motionInFlight;
            private int captureGeneration;

            private void sendMouse(float wheel, boolean buttonEdge) {
                if (viewer != this || !connected || !hasPointerCapture()) return;
                boolean motionOnly = !buttonEdge && wheel == 0;
                if (motionOnly && (motionInFlight || (pendingX == 0 && pendingY == 0))) return;
                String report = "window.dispatchEvent(new CustomEvent('desklink:mouse',{detail:[" +
                    pendingX + "," + pendingY + "," + mouseButtons + "," + wheel + "," +
                    (buttonEdge ? 1 : 0) + "]}))";
                pendingX = pendingY = 0;
                if (!motionOnly) {
                    evaluateJavascript(report, null);
                    return;
                }
                motionInFlight = true;
                int generation = captureGeneration;
                evaluateJavascript(report, result -> {
                    if (generation != captureGeneration) return;
                    motionInFlight = false;
                    sendMouse(0, false);
                });
            }

            @Override public boolean onCapturedPointerEvent(MotionEvent event) {
                if (!connected || viewer != this || !hasPointerCapture()) return false;
                int action = event.getActionMasked();
                if (action == MotionEvent.ACTION_CANCEL) {
                    pendingX = pendingY = 0;
                    mouseButtons = 0;
                    evaluateJavascript("window.dispatchEvent(new CustomEvent('desklink:mouse',{detail:[0,0,0,0,2]}))", null);
                    return true;
                }
                float dx = 0, dy = 0;
                if (action == MotionEvent.ACTION_MOVE || action == MotionEvent.ACTION_HOVER_MOVE) {
                    boolean pad = event.isFromSource(InputDevice.SOURCE_TOUCHPAD);
                    int axisX = pad ? MotionEvent.AXIS_RELATIVE_X : MotionEvent.AXIS_X;
                    int axisY = pad ? MotionEvent.AXIS_RELATIVE_Y : MotionEvent.AXIS_Y;
                    dx = event.getAxisValue(axisX);
                    dy = event.getAxisValue(axisY);
                    for (int i = 0; i < event.getHistorySize(); i++) {
                        dx += event.getHistoricalAxisValue(axisX, i);
                        dy += event.getHistoricalAxisValue(axisY, i);
                    }
                }
                float wheel = 120 * event.getAxisValue(MotionEvent.AXIS_VSCROLL);
                if (Float.isFinite(dx) && Float.isFinite(dy)) {
                    pendingX += dx;
                    pendingY += dy;
                }
                boolean buttonEvent = action == MotionEvent.ACTION_BUTTON_PRESS || action == MotionEvent.ACTION_BUTTON_RELEASE ||
                    action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_UP;
                int buttons = buttonEvent ? event.getButtonState() & 7 : mouseButtons;
                boolean buttonEdge = buttons != mouseButtons;
                if (buttonEdge || (Float.isFinite(wheel) && wheel != 0)) {
                    mouseButtons = buttons;
                    sendMouse(Float.isFinite(wheel) ? wheel : 0, buttonEdge);
                } else sendMouse(0, false);
                return true;
            }
            @Override public void onPointerCaptureChange(boolean captured) {
                super.onPointerCaptureChange(captured);
                if (viewer != this) return;
                if (!captured) {
                    escapePressed = false;
                    captureGeneration++;
                    motionInFlight = false;
                    pendingX = pendingY = 0;
                    mouseButtons = 0;
                }
                evaluateJavascript("window.dispatchEvent(new CustomEvent('desklink:mouse-lock',{detail:" + captured + "}))", null);
            }
        };
        viewer.setBackgroundColor(DARK);
        viewer.getSettings().setJavaScriptEnabled(true);
        viewer.getSettings().setDomStorageEnabled(true);
        viewer.getSettings().setAllowFileAccess(false);
        viewer.getSettings().setAllowContentAccess(false);
        viewer.getSettings().setMediaPlaybackRequiresUserGesture(false);
        String nativeVersion = "";
        try {
            nativeVersion = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (android.content.pm.PackageManager.NameNotFoundException ignored) { }
        viewer.getSettings().setUserAgentString(viewer.getSettings().getUserAgentString() +
            (nativeBridge ? " DesklinkAndroid/1.1 DesklinkClipboard/1 DesklinkOAuth/2" : " DesklinkAndroid/USB") +
            (nativeVersion == null || nativeVersion.isEmpty() ? "" : " DesklinkNativeVersion/" + nativeVersion));
        viewer.setWebViewClient(new WebViewClient() {
            private boolean notified;
            private boolean committed;
            private WebMessagePort clipboardPort;
            private Boolean clipboardAllowed;
            private AlertDialog clipboardPrompt;

            private boolean trusted(WebView view) {
                String location = view.getUrl();
                return nativeBridge && viewer == view && committed && location != null && allowedPage(origin, Uri.parse(location));
            }

            private void connectClipboard(WebView view, String nonce) {
                if (!trusted(view) || !connected || nonce == null || !nonce.matches("[a-f0-9]{32}")) return;
                if (clipboardPort != null) clipboardPort.close();
                WebMessagePort[] channel = view.createWebMessageChannel();
                clipboardPort = channel[0];
                clipboardPort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                    @Override public void onMessage(WebMessagePort port, WebMessage message) {
                        if (port != clipboardPort || !trusted(view) || !connected) return;
                        if (!home && clipboardAllowed == null && clipboardPrompt == null && view.hasWindowFocus()) {
                            clipboardPrompt = new AlertDialog.Builder(ViewerActivity.this)
                                .setTitle("클립보드 연결")
                                .setMessage(origin.getEncodedAuthority() + " 연결에서 이 기기의 클립보드 접근을 허용할까요?")
                                .setPositiveButton("허용", (dialog, which) -> clipboardAllowed = true)
                                .setNegativeButton("거부", (dialog, which) -> clipboardAllowed = false)
                                .setOnCancelListener(dialog -> clipboardAllowed = false)
                                .setOnDismissListener(dialog -> clipboardPrompt = null)
                                .show();
                        }
                        handleClipboard(view, port, message.getData(), home || Boolean.TRUE.equals(clipboardAllowed));
                    }
                });
                Uri target = new Uri.Builder().scheme(origin.getScheme()).encodedAuthority(origin.getEncodedAuthority()).build();
                view.postWebMessage(new WebMessage("desklink:clipboard:" + nonce, new WebMessagePort[]{channel[1]}), target);
            }

            private void blockUnexpectedPage(WebView view, String url) {
                committed = false;
                if (viewer != view || allowedPage(origin, Uri.parse(url))) return;
                view.stopLoading();
                view.post(() -> {
                    if (viewer == view) showDashboard("허용된 호스트 주소를 벗어난 페이지 이동을 차단했습니다.");
                });
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (request.isForMainFrame() &&
                    (!"GET".equals(request.getMethod()) || !allowedPage(origin, url))) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                Uri uri = request.getUrl();
                if ("desklink-app".equals(uri.getScheme())) {
                    if (!trusted(view)) return true;
                    String action = uri.getHost();
                    if ("theme".equals(action)) {
                        String value = uri.getQueryParameter("value");
                        if ("dark".equals(value) || "light".equals(value) || "system".equals(value)) theme = value;
                        bars();
                    } else if ("session".equals(action)) {
                        connected = "open".equals(uri.getQueryParameter("value"));
                        if (!connected) {
                            clipboardAllowed = null;
                            if (clipboardPrompt != null) clipboardPrompt.dismiss();
                        }
                        if (!connected && view.hasPointerCapture()) view.releasePointerCapture();
                        if (connected) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        updateStreamingHints();
                        bars();
                    } else if ("mouse".equals(action)) {
                        if (connected && "lock".equals(uri.getQueryParameter("value")) && view.hasWindowFocus()) {
                            view.requestFocus();
                            view.requestPointerCapture();
                        } else if (view.hasPointerCapture()) view.releasePointerCapture();
                    } else if ("clipboard".equals(action)) {
                        connectClipboard(view, uri.getQueryParameter("nonce"));
                    } else if (home && "direct".equals(action)) {
                        view.post(() -> direct(uri.getQueryParameter("address")));
                    }
                    return true;
                }
                boolean deskOAuth = sameOrigin(origin, uri) && "/api/desk-auth/start".equals(uri.getEncodedPath());
                boolean legacyOAuth = "https".equals(uri.getScheme()) && "word.junhyuk.site".equals(uri.getEncodedAuthority())
                    && "/desklink-auth/".equals(uri.getEncodedPath());
                if (home && trusted(view) && (deskOAuth || legacyOAuth)) {
                    String challenge = uri.getQueryParameter(deskOAuth ? "desk_challenge" : "challenge");
                    String state = uri.getQueryParameter(deskOAuth ? "desk_android" : "android");
                    if (challenge != null && state != null && challenge.matches(URL_TOKEN) && state.matches(URL_TOKEN)) {
                        pendingState = state;
                        openBrowser(uri);
                    }
                    return true;
                }
                if (sameOrigin(origin, uri)) {
                    return !allowedPage(origin, uri);
                }
                if (trusted(view) && request.hasGesture() && "https".equals(uri.getScheme())) openBrowser(uri);
                return true;
            }

            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (viewer == view && connected) {
                    connected = false;
                    updateStreamingHints();
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    if (view.hasPointerCapture()) view.releasePointerCapture();
                    bars();
                }
                clipboardAllowed = null;
                if (clipboardPrompt != null) clipboardPrompt.dismiss();
                if (clipboardPort != null) {
                    clipboardPort.close();
                    clipboardPort = null;
                }
                blockUnexpectedPage(view, url);
            }

            @Override public void onPageCommitVisible(WebView view, String url) {
                if (allowedPage(origin, Uri.parse(url))) committed = true;
                else blockUnexpectedPage(view, url);
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (!trusted(view) || !allowedPage(origin, Uri.parse(url))) return;
                pushSystemTheme();
                view.evaluateJavascript("document.documentElement.dataset.theme", value -> {
                    if (!trusted(view)) return;
                    if ("\"dark\"".equals(value) || "\"light\"".equals(value) || "\"system\"".equals(value)) {
                        theme = value.substring(1, value.length() - 1);
                        bars();
                    }
                });
                if (home && !notified) {
                    notified = true;
                    String stored = getPreferences(MODE_PRIVATE).getString("host", "");
                    view.evaluateJavascript("window.dispatchEvent(new CustomEvent('desklink:host-address',{detail:" +
                        JSONObject.quote(stored) + "}))", null);
                    if (!message.isEmpty()) feedback(message);
                }
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !home) view.post(() -> {
                    if (viewer == view) showDashboard("호스트에 연결할 수 없습니다. 주소와 네트워크 연결을 확인하세요.");
                });
            }
        });
        viewer.setWebChromeClient(new WebChromeClient() {
            @Override public void onShowCustomView(View content, CustomViewCallback callback) {
                if (fullscreen != null) { callback.onCustomViewHidden(); return; }
                fullscreen = content;
                exitFullscreen = callback;
                stage.addView(content);
                bars();
            }

            @Override public void onHideCustomView() { leaveFullscreen(); }
        });
        stage.addView(viewer, new FrameLayout.LayoutParams(-1, -1));
        usbViewer = !nativeBridge;
        updateStreamingHints();
        bars();
        viewer.loadUrl(origin.toString());
    }

    private static String clipboardRevision(ClipboardManager clipboard) {
        ClipDescription description = clipboard.getPrimaryClipDescription();
        return description == null ? "-" : Long.toString(description.getTimestamp());
    }

    private void handleClipboard(WebView view, WebMessagePort port, String data, boolean allowed) {
        if (data == null || data.length() > 50000) return;
        JSONObject response = new JSONObject();
        try {
            JSONObject request = new JSONObject(data);
            response.put("id", request.getInt("id"));
            if (!allowed) throw new IllegalStateException("이 직접 연결의 클립보드 접근을 허용해 주세요.");
            if (!view.hasWindowFocus()) throw new IllegalStateException();
            ClipboardManager clipboard = getSystemService(ClipboardManager.class);
            Object value = JSONObject.NULL;
            switch (request.getString("action")) {
                case "revision":
                    value = clipboardRevision(clipboard);
                    break;
                case "read":
                    ClipData clip = clipboard.getPrimaryClip();
                    if (clip != null && clip.getItemCount() > 0) {
                        CharSequence text = clip.getItemAt(0).getText();
                        if (text != null) {
                            if (text.length() > 16384) throw new IllegalStateException("클립보드 텍스트가 너무 깁니다.");
                            value = text.toString();
                        }
                    }
                    break;
                case "write":
                    String text = request.getString("text");
                    if (text.length() > 8192) throw new IllegalArgumentException();
                    clipboard.setPrimaryClip(ClipData.newPlainText("Desklink", text));
                    value = clipboardRevision(clipboard);
                    break;
                default: throw new IllegalArgumentException();
            }
            response.put("ok", true);
            response.put("value", value);
        } catch (Exception error) {
            try {
                response.put("ok", false);
                if (error instanceof IllegalStateException) response.put("message", error.getMessage());
            } catch (org.json.JSONException ignored) { return; }
        }
        port.postMessage(new WebMessage(response.toString()));
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        Uri uri = intent.getData();
        if (uri == null || !dashboard || viewer == null || pendingState == null ||
            !"desklink-auth".equals(uri.getScheme()) || !"callback".equals(uri.getEncodedAuthority()) ||
            (uri.getPath() != null && !uri.getPath().isEmpty()) || uri.getFragment() != null) return;
        String code = uri.getQueryParameter("code");
        String state = uri.getQueryParameter("state");
        if (!pendingState.equals(state) || code == null || !code.matches(URL_TOKEN)) return;
        pendingState = null;
        viewer.loadUrl(HOME.buildUpon().appendQueryParameter("code", code)
            .appendQueryParameter("state", state).build().toString());
    }

    private void leaveFullscreen() {
        if (fullscreen == null) return;
        stage.removeView(fullscreen);
        fullscreen = null;
        exitFullscreen.onCustomViewHidden();
        exitFullscreen = null;
        bars();
    }

    private void closeViewer() {
        leaveFullscreen();
        connected = false;
        usbViewer = false;
        updateStreamingHints();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (viewer == null) return;
        escapePressed = false;
        stage.removeView(viewer);
        viewer.destroy();
        viewer = null;
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        updateStreamingHints();
        pushSystemTheme();
        bars();
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_ESCAPE && viewer != null && viewer.hasPointerCapture()) {
            boolean down = event.getAction() == KeyEvent.ACTION_DOWN;
            if ((down || event.getAction() == KeyEvent.ACTION_UP) && escapePressed != down) {
                escapePressed = down;
                boolean legacyTap = !down && !event.isCanceled();
                viewer.evaluateJavascript("if (window.dispatchEvent(new CustomEvent('desklink:escape-key'," +
                    "{detail:" + down + ",cancelable:true})) && " + legacyTap + ") " +
                    "window.dispatchEvent(new Event('desklink:escape'))", null);
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    private boolean usbViewer;

    private void updateStreamingHints() {
        boolean active = (connected || usbViewer) && resumed;
        WindowManager.LayoutParams attrs = getWindow().getAttributes();
        float preferred = 0;
        Display display = stage.getDisplay();
        if (active && display != null) {
            Display.Mode current = display.getMode();
            for (Display.Mode mode : display.getSupportedModes()) {
                if (mode.getPhysicalWidth() == current.getPhysicalWidth()
                    && mode.getPhysicalHeight() == current.getPhysicalHeight()) {
                    preferred = Math.max(preferred, mode.getRefreshRate());
                }
            }
        }
        if (attrs.preferredRefreshRate != preferred) {
            attrs.preferredRefreshRate = preferred;
            getWindow().setAttributes(attrs);
        }
        if (Build.VERSION.SDK_INT < 29) return;
        try {
            if (active && streamingWifi == null) {
                WifiManager wifi = getApplicationContext().getSystemService(WifiManager.class);
                if (wifi != null) {
                    WifiManager.WifiLock lock = wifi.createWifiLock(
                        WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "Desklink:stream");
                    lock.acquire();
                    streamingWifi = lock;
                }
            } else if (!active && streamingWifi != null) {
                if (streamingWifi.isHeld()) streamingWifi.release();
                streamingWifi = null;
            }
        } catch (RuntimeException unavailable) {
            // Optional Wi-Fi service or lock unavailable. Keep the WebRTC session.
            streamingWifi = null;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        updateStreamingHints();
    }

    @Override protected void onPause() {
        resumed = false;
        updateStreamingHints();
        escapePressed = false;
        if (viewer != null) {
            if (viewer.hasPointerCapture()) viewer.releasePointerCapture();
        }
        super.onPause();
    }

    @Override public void onBackPressed() {
        if (viewer != null && viewer.hasPointerCapture()) { viewer.releasePointerCapture(); return; }
        if (viewer == null) { super.onBackPressed(); return; }
        viewer.evaluateJavascript("window.dispatchEvent(new Event('desklink:back',{cancelable:true}))", handled -> {
            if ("false".equals(handled)) return;
            if (fullscreen != null) leaveFullscreen();
            else if (!dashboard) showDashboard("");
            else if (!connected) super.onBackPressed();
        });
    }

    @Override protected void onDestroy() {
        closeViewer();
        super.onDestroy();
    }
}
