# Buzz! Messenger Android APK

This is a small Android shell. It opens your live Render site in a WebView, so chat, rooms, photos, and slash commands still run on the server.

Default URL: `https://instant-link-share.onrender.com`

Change it in `gradle.properties` (`CHAT_URL=...`) before you build.

## Get an APK from GitHub

1. Push this `android-app` folder to GitHub.
2. Open the repo → **Actions** → **Build Android APK**.
3. Run the workflow (or wait for the push to finish).
4. Download the `buzz-messenger-debug` artifact.
5. Unzip it and copy `app-debug.apk` to your phone.
6. On Android: allow install from this source, then open the APK.

## Build on your computer

Install Android Studio, open the `android-app` folder, then:

```bash
cd android-app
./gradlew assembleDebug
```

The APK lands at:

`app/build/outputs/apk/debug/app-debug.apk`
