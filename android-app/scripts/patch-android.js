// Applies SafariBet-specific settings to the generated Capacitor Android project. Tolerant: warns instead of failing.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..', 'android', 'app');
const versionName = process.env.VERSION_NAME || '1.0.0';
const versionCode = parseInt(process.env.VERSION_CODE || '1', 10);
function edit(file, fn) {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) return console.warn('skip (missing):', file);
  const before = fs.readFileSync(p, 'utf8'), after = fn(before);
  if (after === before) console.warn('no change:', file); else fs.writeFileSync(p, after);
}
edit('build.gradle', s => s
  .replace(/versionCode\s+\d+/, 'versionCode ' + versionCode)
  .replace(/versionName\s+"[^"]*"/, 'versionName "' + versionName + '"'));
edit('src/main/AndroidManifest.xml', s => {
  if (!/android:allowBackup=/.test(s)) s = s.replace('<application', '<application android:allowBackup="false"');
  else s = s.replace(/android:allowBackup="[^"]*"/, 'android:allowBackup="false"');
  if (!/screenOrientation/.test(s)) s = s.replace('<activity', '<activity android:screenOrientation="portrait"');
  return s;
});
edit('src/main/res/values/styles.xml', s => s.includes('statusBarColor') ? s :
  s.replace(/(<style name="AppTheme\.NoActionBar"[^>]*>)/, '$1\n        <item name="android:statusBarColor">#0a0e0a</item>\n        <item name="android:navigationBarColor">#0a0e0a</item>'));

// ── Pull-to-refresh: wrap the WebView in a SwipeRefreshLayout ──
edit('build.gradle', s => s.includes('swiperefreshlayout') ? s :
  s.replace(/dependencies\s*\{/, 'dependencies {\n    implementation "androidx.swiperefreshlayout:swiperefreshlayout:1.1.0"'));
const javaDir = path.join(root, 'src', 'main', 'java', 'top', 'safaribet', 'app');
fs.mkdirSync(javaDir, { recursive: true });
fs.writeFileSync(path.join(javaDir, 'MainActivity.java'), `package top.safaribet.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final String HOME = "https://safaribet.top";
    // Same id the server sends in every push (android.notification.channel_id) and the web app uses for local notifications.
    private static final String CHANNEL_ID = "safaribet_alerts";
    // Pages a notification tap may open (the server sends one of these in the "url" data field).
    private static final String[] PUSH_PATHS = {"/", "/my-bets", "/account", "/deposit", "/withdraw", "/casino", "/referral", "/jackpot"};

    @Override
    public void onCreate(Bundle savedInstanceState) {
        installCrashLogger();
        super.onCreate(savedInstanceState);
        // Push-notification helpers must never be able to stop the app from opening.
        try { createNotificationChannel(); } catch (Throwable ignored) { }
        try { exposeNativeInfo(); } catch (Throwable ignored) { }
        showSplashOverlay();
    }

    // Lets the website ask "is Firebase really set up in this APK?" so it never calls Firebase when it is not
    // (calling it without google-services.json would crash the app).
    private void exposeNativeInfo() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        getBridge().getWebView().addJavascriptInterface(new Object() {
            @JavascriptInterface
            public boolean hasFirebase() {
                return getResources().getIdentifier("google_app_id", "string", getPackageName()) != 0;
            }
        }, "SBNative");
    }

    // If the app ever crashes, write the error to Downloads/safaribet-crash.txt so it can be read and the cause fixed.
    private void installCrashLogger() {
        try {
            final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
                @Override
                public void uncaughtException(Thread thread, Throwable error) {
                    try {
                        java.io.StringWriter sw = new java.io.StringWriter();
                        error.printStackTrace(new java.io.PrintWriter(sw));
                        String text = "SafariBet crash " + new java.util.Date() + "\\nAndroid " + Build.VERSION.RELEASE + " / " + Build.MODEL + "\\n\\n" + sw;
                        if (Build.VERSION.SDK_INT >= 29) {
                            android.content.ContentValues v = new android.content.ContentValues();
                            v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, "safaribet-crash.txt");
                            v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "text/plain");
                            v.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS);
                            Uri uri = getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                            if (uri != null) {
                                java.io.OutputStream out = getContentResolver().openOutputStream(uri);
                                if (out != null) { out.write(text.getBytes("UTF-8")); out.close(); }
                            }
                        }
                    } catch (Throwable ignored) { }
                    if (previous != null) previous.uncaughtException(thread, error);
                }
            });
        } catch (Throwable ignored) { }
    }

    // High-importance channel (banner + sound, visible on the lock screen) for push and local notifications. It is created
    // here, at every start, so it already exists when the first push arrives while the app is closed.
    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "SafariBet alerts", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Bet results, deposits, withdrawals, bonuses and announcements");
        ch.enableVibration(true);
        nm.createNotificationChannel(ch);
    }

    // Tapping a push notification while the app is closed, in the background or the phone was locked: Android starts the app
    // with the push data as intent extras. Our server sends the page to open in "url" (plus "notificationId").
    // Only these known same-site pages are accepted, so a forged notification can never open another site.
    private boolean openPushTarget(Intent intent) {
        if (intent == null) return false;
        Bundle extras = intent.getExtras();
        if (extras == null) return false;
        Object u = extras.get("url");
        Object id = extras.get("notificationId");
        if (!(u instanceof String) || !(id instanceof String)) return false;   // not one of our pushes
        intent.removeExtra("url");
        intent.removeExtra("notificationId");
        String path = (String) u;
        boolean known = false;
        for (String p : PUSH_PATHS) if (p.equals(path)) known = true;
        if (!known) return false;
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return false;
        webView.loadUrl(HOME + path);
        return true;
    }

    // Launch screen: the SafariBet icon, a row of sport icons and moving dots, shown until the site has loaded.
    private void showSplashOverlay() {
        final float d = getResources().getDisplayMetrics().density;
        final int GREEN = 0xFF00C853, DIM = 0x44FFFFFF;
        final FrameLayout overlay = new FrameLayout(this);
        overlay.setBackgroundColor(0xFF0A0E0A);
        overlay.setClickable(true);

        ImageView tile = new ImageView(this);
        int tileRes = getResources().getIdentifier("splash_tile", "drawable", getPackageName());
        if (tileRes != 0) tile.setImageResource(tileRes);
        overlay.addView(tile, new FrameLayout.LayoutParams((int) (150 * d), (int) (150 * d), Gravity.CENTER));

        LinearLayout bottom = new LinearLayout(this);
        bottom.setOrientation(LinearLayout.VERTICAL);
        bottom.setGravity(Gravity.CENTER_HORIZONTAL);

        LinearLayout icons = new LinearLayout(this);
        icons.setOrientation(LinearLayout.HORIZONTAL);
        icons.setGravity(Gravity.CENTER);
        int[] sports = {0x26BD, 0x1F3C0, 0x1F3BE, 0x1F3D0, 0x1F3C6};
        for (int cp : sports) {
            TextView t = new TextView(this);
            t.setText(new String(Character.toChars(cp)));
            t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28);
            t.setPadding((int) (9 * d), 0, (int) (9 * d), 0);
            icons.addView(t);
        }
        bottom.addView(icons);

        LinearLayout dotsRow = new LinearLayout(this);
        dotsRow.setOrientation(LinearLayout.HORIZONTAL);
        dotsRow.setGravity(Gravity.CENTER);
        final View[] dots = new View[5];
        for (int i = 0; i < dots.length; i++) {
            View dot = new View(this);
            GradientDrawable g = new GradientDrawable();
            g.setShape(GradientDrawable.OVAL);
            g.setColor(i == 0 ? GREEN : DIM);
            dot.setBackground(g);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams((int) (8 * d), (int) (8 * d));
            lp.setMargins((int) (6 * d), (int) (18 * d), (int) (6 * d), 0);
            dotsRow.addView(dot, lp);
            dots[i] = dot;
        }
        bottom.addView(dotsRow);

        FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM);
        blp.bottomMargin = (int) (72 * d);
        overlay.addView(bottom, blp);

        addContentView(overlay, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        final Handler h = new Handler(Looper.getMainLooper());
        final long start = System.currentTimeMillis();
        final int[] step = {0};
        h.postDelayed(new Runnable() {
            @Override
            public void run() {
                step[0]++;
                for (int i = 0; i < dots.length; i++) {
                    ((GradientDrawable) dots[i].getBackground()).setColor(i == step[0] % dots.length ? GREEN : DIM);
                }
                long elapsed = System.currentTimeMillis() - start;
                WebView w = getBridge() != null ? getBridge().getWebView() : null;
                String u = w != null ? w.getUrl() : null;
                boolean loaded = w != null && u != null && u.startsWith("http") && w.getProgress() >= 100;
                if ((loaded && elapsed >= 2600) || elapsed >= 10000) {
                    overlay.animate().alpha(0f).setDuration(300).withEndAction(new Runnable() {
                        @Override
                        public void run() {
                            ViewGroup p = (ViewGroup) overlay.getParent();
                            if (p != null) p.removeView(overlay);
                        }
                    }).start();
                    return;
                }
                h.postDelayed(this, 350);
            }
        }, 350);
    }

    @Override
    public void onStart() {
        super.onStart();
        setupPullToRefresh();
        askNotificationPermission();
        openLink(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openLink(intent);
    }

    // A safaribet.top link tapped anywhere (WhatsApp, SMS, browser...) opens inside the app, on that exact page.
    private void openLink(Intent intent) {
        if (intent == null) return;
        if (openPushTarget(intent)) return;
        Uri data = intent.getData();
        if (data == null) return;
        String url = data.toString();
        intent.setData(null);
        if (!url.startsWith(HOME)) return;
        WebView webView = getBridge().getWebView();
        if (webView != null) webView.loadUrl(url);
    }

    // Android 13+ needs the user to allow notifications.
    private void askNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
        }
    }

    private void setupPullToRefresh() {
        final WebView webView = getBridge().getWebView();
        if (webView == null || webView.getParent() instanceof SwipeRefreshLayout) return;
        ViewGroup parent = (ViewGroup) webView.getParent();
        int index = parent.indexOfChild(webView);
        ViewGroup.LayoutParams lp = webView.getLayoutParams();
        parent.removeView(webView);
        final SwipeRefreshLayout swipe = new SwipeRefreshLayout(this);
        swipe.addView(webView, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        parent.addView(swipe, index, lp != null ? lp : new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        swipe.setColorSchemeColors(0xFF00C853);
        swipe.setProgressBackgroundColorSchemeColor(0xFF0A0E0A);
        swipe.setOnRefreshListener(new SwipeRefreshLayout.OnRefreshListener() {
            @Override
            public void onRefresh() {
                String url = webView.getUrl();
                if (url == null || !url.startsWith(HOME)) webView.loadUrl(HOME); else webView.reload();
                swipe.postDelayed(new Runnable() { @Override public void run() { swipe.setRefreshing(false); } }, 1200);
            }
        });
    }
}
`);
// Links to safaribet.top open in this app (Android App Links); permission for notifications.
edit('src/main/AndroidManifest.xml', s => {
  if (!s.includes('POST_NOTIFICATIONS')) s = s.replace('<application', '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n    <application');
  if (!s.includes('android:host="safaribet.top"')) s = s.replace('</activity>',
    '    <intent-filter android:autoVerify="true">\n' +
    '            <action android:name="android.intent.action.VIEW" />\n' +
    '            <category android:name="android.intent.category.DEFAULT" />\n' +
    '            <category android:name="android.intent.category.BROWSABLE" />\n' +
    '            <data android:scheme="https" android:host="safaribet.top" />\n' +
    '        </intent-filter>\n    </activity>');
  return s;
});
// Launch screen: plain dark background, the big logo comes from the splash image (no small icon in a circle)
edit('src/main/res/values/styles.xml', s => s.includes('windowSplashScreenBackground') ? s :
  s.replace(/(<style name="AppTheme\.NoActionBarLaunch"[^>]*>)/, '$1\n        <item name="windowSplashScreenBackground">#0a0e0a</item>\n        <item name="windowSplashScreenAnimatedIcon">@drawable/splash_logo</item>'));
console.log('pull-to-refresh added');

// ── Firebase Cloud Messaging (push notifications) ──
// Default channel / icon / colour Firebase uses when a push arrives while the app is closed (the server also sends them per message).
edit('src/main/AndroidManifest.xml', s => {
  if (s.includes('com.google.firebase.messaging.default_notification_channel_id')) return s;
  return s.replace('</application>',
    '    <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="safaribet_alerts" />\n' +
    '        <meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_safaribet" />\n' +
    '        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/sb_notification_color" />\n' +
    '    </application>');
});
// Status-bar icon (Android requires a flat, single-colour icon: a white bell) and the accent colour.
const resDir = path.join(root, 'src', 'main', 'res');
fs.mkdirSync(path.join(resDir, 'drawable'), { recursive: true });
fs.mkdirSync(path.join(resDir, 'values'), { recursive: true });
fs.writeFileSync(path.join(resDir, 'drawable', 'ic_stat_safaribet.xml'),
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="24dp" android:height="24dp" android:viewportWidth="24" android:viewportHeight="24">\n' +
  '    <path android:fillColor="#FFFFFFFF" android:pathData="M12,22c1.1,0 2,-0.9 2,-2h-4c0,1.1 0.89,2 2,2zM18,16v-5c0,-3.07 -1.64,-5.64 -4.5,-6.32V4c0,-0.83 -0.67,-1.5 -1.5,-1.5s-1.5,0.67 -1.5,1.5v0.68C7.63,5.36 6,7.92 6,11v5l-2,2v1h16v-1l-2,-2z" />\n' +
  '</vector>\n');
fs.writeFileSync(path.join(resDir, 'values', 'safaribet_push.xml'),
  '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="sb_notification_color">#00C853</color>\n</resources>\n');

// Firebase config: google-services.json comes from the build (a GitHub secret), never from Git. Without it the app still builds
// and works, but cannot receive push notifications (the web app then keeps using its local-notification fallback).
if (!fs.existsSync(path.join(root, 'google-services.json'))) console.warn('WARNING: android/app/google-services.json is missing - this APK will NOT receive push notifications.');
// The Capacitor template already applies the Google Services Gradle plugin when google-services.json exists; make sure of it.
edit('build.gradle', s => s.includes('com.google.gms.google-services') ? s :
  s.trimEnd() + "\n\ntry {\n    def servicesJSON = file('google-services.json')\n    if (servicesJSON.text) {\n        apply plugin: 'com.google.gms.google-services'\n    }\n} catch(Exception e) {\n    logger.info(\"google-services.json not found, google-services plugin not applied. Push Notifications won't work\")\n}\n");
{
  const rootGradle = path.join(root, '..', 'build.gradle');
  if (fs.existsSync(rootGradle)) {
    const g = fs.readFileSync(rootGradle, 'utf8');
    if (!g.includes('com.google.gms:google-services')) {
      const g2 = g.replace(/(classpath\s+['"]com\.android\.tools\.build:gradle:[^'"]+['"])/, "$1\n        classpath 'com.google.gms:google-services:4.4.2'");
      if (g2 === g) console.warn('could not add the google-services classpath to android/build.gradle'); else fs.writeFileSync(rootGradle, g2);
    }
  }
}

console.log('patched: versionName', versionName, 'versionCode', versionCode);
