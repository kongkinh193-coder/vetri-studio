#!/usr/bin/env bash
set -e

echo "=== Installing Dependencies for VETRI Studio ==="
npm install

if [ ! -d "android" ]; then
  echo "=== Initializing Capacitor Android Project ==="
  npx cap add android
fi

echo "=== Syncing Web Assets to Android ==="
npx cap sync android

echo "=== Compiling Debug APK ==="
cd android
./gradlew assembleDebug

echo ""
echo "Done! Your VETRI Studio APK is at: android/app/build/outputs/apk/debug/app-debug.apk"
