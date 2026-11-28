package com.kendaiworks.twa;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private static final String CHANNEL_ID = "kendai_works_default";
    private static final String CHANNEL_NAME = "KENDAI WORKS 通知";
    private static final String CHANNEL_DESC = "メッセージ・タスク・予定の通知";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createNotificationChannel();
        applySystemBarInsets();
    }

    /**
     * Android 15 以降は画面の端まで描画される (edge-to-edge) 仕様。
     * 端末ごと・画面ごとに余白がばらつかないよう、ステータスバー・ジェスチャーバー・
     * ノッチの分は、アプリ側で WebView の外側に余白として確保する。
     * WebView には余白を渡さない (env(safe-area-inset-*) は常に 0 になる) ので、
     * 画面側 (CSS) の余白と二重にならない。キーボードが出たときの余白もここで確保する。
     */
    private void applySystemBarInsets() {
        View decor = getWindow().getDecorView();
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        // 余白の部分に見える色 (白) と、その上に出る時計・電池などの文字色 (暗い色)
        decor.setBackgroundColor(Color.WHITE);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), decor);
        controller.setAppearanceLightStatusBars(true);
        controller.setAppearanceLightNavigationBars(true);

        ViewCompat.setOnApplyWindowInsetsListener(decor, (v, insets) -> {
            Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime());
            int bottom = imeVisible ? Math.max(bars.bottom, ime.bottom) : bars.bottom;
            v.setPadding(bars.left, bars.top, bars.right, bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(decor);
    }

    private void createNotificationChannel() {
        // Android 8.0 (API 26) 以降は通知チャンネルが必須
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription(CHANNEL_DESC);
            channel.enableVibration(true);
            channel.enableLights(true);

            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }
}
