package com.kendaiworks.twa;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private static final String CHANNEL_ID = "kendai_works_default";
    private static final String CHANNEL_NAME = "KENDAI WORKS 通知";
    private static final String CHANNEL_DESC = "メッセージ・タスク・予定の通知";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // アプリ独自の処理(端末のカレンダーへ予定を追加)。super.onCreate より前に登録する
        registerPlugin(DeviceCalendarPlugin.class);
        super.onCreate(savedInstanceState);
        createNotificationChannel();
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
