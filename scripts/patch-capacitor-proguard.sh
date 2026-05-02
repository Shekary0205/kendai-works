#!/bin/sh
# Capacitor 6 のAndroidビルドファイルを Gradle 9 互換にパッチ
# proguard-android.txt → proguard-android-optimize.txt
# npm install 後に node_modules を上書きされても自動復旧する
# Vercel 等のLinux環境とmacOSの両方で動作するよう実装

# エラーで止めない（Linux/Vercelでは sed -i '' が無効でも処理を続行）
set +e

FILES="
node_modules/@capacitor/splash-screen/android/build.gradle
node_modules/@capacitor/app/android/build.gradle
node_modules/@capacitor/push-notifications/android/build.gradle
node_modules/@capacitor/preferences/android/build.gradle
node_modules/@capacitor/android/capacitor/build.gradle
node_modules/@capacitor/status-bar/android/build.gradle
node_modules/@capacitor/filesystem/android/build.gradle
node_modules/@capacitor/share/android/build.gradle
node_modules/@capacitor/browser/android/build.gradle
"

# OS判定で sed の構文を使い分け
case "$(uname)" in
  Darwin*) SED_INPLACE="sed -i ''" ;;
  *)       SED_INPLACE="sed -i" ;;
esac

for f in $FILES; do
  if [ -f "$f" ]; then
    if grep -q "proguard-android.txt" "$f" 2>/dev/null; then
      eval $SED_INPLACE 's/proguard-android.txt/proguard-android-optimize.txt/g' "$f" 2>/dev/null
      echo "[patch] $f"
    fi
  fi
done

# 必ず成功扱いにする（Capacitor未使用のCI環境でも失敗させない）
exit 0
