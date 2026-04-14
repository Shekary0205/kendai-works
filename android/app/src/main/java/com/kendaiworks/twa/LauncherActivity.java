package com.kendaiworks.twa;

import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;

import androidx.browser.customtabs.CustomTabsIntent;
import androidx.browser.trusted.TrustedWebActivityIntentBuilder;

import android.app.Activity;
import android.content.Intent;
import android.util.Log;

/**
 * KENDAI WORKS - TWA Launcher Activity
 *
 * Trusted Web Activity で PWA を全画面表示します。
 * Chrome がインストールされている場合は TWA として起動し、
 * アドレスバーなしのネイティブアプリ風体験を提供します。
 * Chrome がない場合は Custom Tabs にフォールバックします。
 */
public class LauncherActivity extends Activity {

    private static final String TAG = "KendaiWorksTWA";
    private static final Uri LAUNCH_URI = Uri.parse("https://kendai-works.vercel.app");

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // プッシュ通知のディープリンク処理
        Uri launchUri = LAUNCH_URI;
        Intent intent = getIntent();
        if (intent != null && intent.getData() != null) {
            launchUri = intent.getData();
        }

        try {
            // TWA として起動
            TrustedWebActivityIntentBuilder builder = new TrustedWebActivityIntentBuilder(launchUri);
            Intent twaIntent = builder.build(new CustomTabsIntent.Builder().build()).getIntent();
            twaIntent.setPackage(getPreferredCustomTabsPackage());

            if (twaIntent.getPackage() != null) {
                startActivity(twaIntent);
                finish();
                return;
            }
        } catch (Exception e) {
            Log.e(TAG, "TWA launch failed, falling back to Custom Tabs", e);
        }

        // フォールバック: Custom Tabs で開く
        try {
            CustomTabsIntent customTabsIntent = new CustomTabsIntent.Builder()
                    .setShowTitle(true)
                    .build();
            customTabsIntent.launchUrl(this, launchUri);
        } catch (Exception e) {
            Log.e(TAG, "Custom Tabs failed, opening in browser", e);
            Intent browserIntent = new Intent(Intent.ACTION_VIEW, launchUri);
            startActivity(browserIntent);
        }

        finish();
    }

    /**
     * Custom Tabs をサポートするブラウザパッケージ名を取得
     */
    private String getPreferredCustomTabsPackage() {
        // Chrome を優先
        String[] candidates = {
                "com.android.chrome",
                "com.chrome.beta",
                "com.chrome.dev",
                "com.chrome.canary"
        };

        PackageManager pm = getPackageManager();
        for (String pkg : candidates) {
            try {
                pm.getPackageInfo(pkg, 0);
                return pkg;
            } catch (PackageManager.NameNotFoundException e) {
                // このパッケージは存在しない
            }
        }
        return null;
    }
}
