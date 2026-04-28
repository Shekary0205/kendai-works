#!/bin/sh
# Capacitor 6 のAndroidビルドファイルを Gradle 9 互換にパッチ
# proguard-android.txt → proguard-android-optimize.txt
# npm install 後に node_modules を上書きされても自動復旧する

set -e

FILES="
node_modules/@capacitor/splash-screen/android/build.gradle
node_modules/@capacitor/app/android/build.gradle
node_modules/@capacitor/push-notifications/android/build.gradle
node_modules/@capacitor/android/capacitor/build.gradle
node_modules/@capacitor/status-bar/android/build.gradle
"

for f in $FILES; do
  if [ -f "$f" ]; then
    if grep -q "proguard-android.txt" "$f"; then
      sed -i '' "s/proguard-android.txt/proguard-android-optimize.txt/g" "$f"
      echo "[patch] $f"
    fi
  fi
done
