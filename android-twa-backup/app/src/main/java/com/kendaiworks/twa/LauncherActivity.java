package com.kendaiworks.twa;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;

/**
 * KENDAI WORKS - TWA Launcher Activity
 *
 * Trusted Web Activity で PWA を全画面表示します。
 * Chrome がインストールされている場合は TWA として起動し、
 * アドレスバーなしのネイティブアプリ風体験を提供します。
 * Chrome がない場合は通常のブラウザにフォールバックします。
 */
public class LauncherActivity extends Activity {

    private static final String TAG = "KendaiWorksTWA";
    private static final Uri LAUNCH_URI = Uri.parse("https://kendai-works.vercel.app");

    // TWA として起動するための Extra キー
    private static final String EXTRA_LAUNCH_AS_TRUSTED_WEB_ACTIVITY =
            "android.support.customtabs.extra.LAUNCH_AS_TRUSTED_WEB_ACTIVITY";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // ディープリンク経由で起動された場合は、その URI を使う
        Uri launchUri = LAUNCH_URI;
        Intent incoming = getIntent();
        if (incoming != null && incoming.getData() != null) {
            launchUri = incoming.getData();
        }

        String chromePackage = getPreferredCustomTabsPackage();

        if (chromePackage != null) {
            // TWA として起動（Chromeがインストール済み）
            Intent twaIntent = new Intent(Intent.ACTION_VIEW, launchUri);
            twaIntent.setPackage(chromePackage);
            twaIntent.putExtra(EXTRA_LAUNCH_AS_TRUSTED_WEB_ACTIVITY, true);

            try {
                startActivity(twaIntent);
                finish();
                return;
            } catch (Exception e) {
                Log.e(TAG, "TWA launch failed", e);
            }
        }

        // フォールバック: 通常のブラウザで開く
        try {
            Intent browserIntent = new Intent(Intent.ACTION_VIEW, launchUri);
            startActivity(browserIntent);
        } catch (Exception e) {
            Log.e(TAG, "Browser launch failed", e);
        }

        finish();
    }

    /**
     * Custom Tabs / TWA をサポートするブラウザパッケージ名を取得
     */
    private String getPreferredCustomTabsPackage() {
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
