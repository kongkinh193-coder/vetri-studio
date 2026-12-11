# VETRI Studio — PC Software & Android APK Source Bundle

This project packages **VETRI Studio** (AI Content Detector + Multi-Mode Humanizer + Before/After Comparison, styled with a Red & Yellow interface) into:
- **PC Software**: Windows `.exe` (installer + portable), macOS `.dmg`, or Linux `.AppImage` via **Electron**
- **Android App**: `.apk` via **Capacitor**

It runs offline using built-in stylometry and local rewriting, and optionally upgrades to **Hybrid Neural AI** when you add a Google AI Studio Gemini API key inside the app's **API Settings** menu.

---

## Option 1: Build Both `.exe` and `.apk` in the Cloud (No Android Studio Needed)

1. Create a repository on GitHub and upload all files from this folder (including the hidden `.github` folder).
2. Open the **Actions** tab in your GitHub repo.
3. Click **Build VETRI Studio PC (.exe) & Android (.apk)** -> **Run workflow**.
4. Download both compiled files from the **Artifacts** section at the bottom of the run:
   - `VETRI-Studio-Windows-PC` (`.exe` installer & portable executable)
   - `VETRI-Studio-Android-APK` (`app-debug.apk`)

---

## Option 2: Build PC Software Locally (Windows / macOS / Linux)

**Requirement:** Node.js 20 LTS

```bash
npm install
npm start          # Launch VETRI Studio desktop app immediately
```

To package into an installable app:
- **Windows (`.exe`)**: `npm run build:win` (or double-click `build-windows.bat`)
- **macOS (`.dmg`)**: `npm run build:mac`
- **Linux (`.AppImage`)**: `npm run build:linux`

Your compiled PC software will appear inside the `dist/` folder.

---

## Option 3: Build Android APK Locally

**Requirements:** Node.js 20 LTS + Java 17 + Android Studio (with Android SDK)

```bash
npm install
npx cap add android
npx cap sync android
```

Then either:
- Run `npx cap open android` and click **Build -> Build Bundle(s) / APK(s) -> Build APK(s)** in Android Studio, **or**
- Compile from the terminal:
  ```bash
  cd android
  ./gradlew assembleDebug
  ```
Your APK will be created at: `android/app/build/outputs/apk/debug/app-debug.apk`.
