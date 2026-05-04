#!/bin/sh
# Play Store 提出用の署名済み AAB をビルドするスクリプト
#
# 前提:
#   - android/keystore.properties が用意されていること
#     (android/keystore.properties.template を参考に作成)
#   - keytool で作成したキーストアファイルがアクセス可能なこと
#
# 出力:
#   android/app/build/outputs/bundle/release/app-release.aab

set -e

cd "$(dirname "$0")/.."

if [ ! -f android/keystore.properties ]; then
  echo "ERROR: android/keystore.properties が見つかりません。"
  echo "       android/keystore.properties.template をコピーして実値を記入してください。"
  exit 1
fi

echo "==> Web ビルド (vite)"
npm run build

echo "==> Capacitor 同期"
npx cap sync android

echo "==> Android リリース AAB ビルド"
cd android
./gradlew bundleRelease

AAB_PATH="app/build/outputs/bundle/release/app-release.aab"
if [ -f "$AAB_PATH" ]; then
  echo ""
  echo "✅ AAB が生成されました:"
  echo "   $(pwd)/$AAB_PATH"
  echo ""
  echo "ファイルサイズ:"
  ls -lh "$AAB_PATH" | awk '{print "   " $5}'
  echo ""
  echo "次のステップ: Google Play Console にこの AAB をアップロード"
else
  echo "❌ AAB が見つかりません。エラーログを確認してください。"
  exit 1
fi
