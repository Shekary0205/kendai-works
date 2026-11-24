package com.kendaiworks.twa;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.provider.CalendarContract;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * スケジュールの予定を、端末のカレンダーアプリの「新しい予定」画面に入れて開く。
 * 保存は利用者がカレンダーアプリで押すので、カレンダーの読み書きの権限は要らない。
 */
@CapacitorPlugin(name = "DeviceCalendar")
public class DeviceCalendarPlugin extends Plugin {

    @PluginMethod
    public void addEvent(PluginCall call) {
        String title = call.getString("title", "予定");
        String description = call.getString("description");
        String location = call.getString("location");
        Double begin = call.getDouble("begin");
        Double end = call.getDouble("end");
        if (begin == null || end == null) {
            call.reject("begin と end が必要です");
            return;
        }

        Intent intent = new Intent(Intent.ACTION_INSERT)
                .setData(CalendarContract.Events.CONTENT_URI)
                .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, begin.longValue())
                .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end.longValue())
                .putExtra(CalendarContract.Events.TITLE, title)
                .putExtra(CalendarContract.Events.EVENT_TIMEZONE, "Asia/Tokyo");
        if (description != null && !description.isEmpty()) {
            intent.putExtra(CalendarContract.Events.DESCRIPTION, description);
        }
        if (location != null && !location.isEmpty()) {
            intent.putExtra(CalendarContract.Events.EVENT_LOCATION, location);
        }

        try {
            getActivity().startActivity(intent);
            call.resolve(new JSObject());
        } catch (ActivityNotFoundException e) {
            call.reject("カレンダーのアプリが見つかりません", "NO_CALENDAR_APP");
        }
    }
}
