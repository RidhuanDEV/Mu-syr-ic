# Install Musyric on a phone or a Mac

Phones and Macs use **server mode**: your Musyric server downloads the albums, the app copies them to the
device and plays them offline. The app already knows the server. To create your account you need the
**invite code** from the person who runs Musyric.

## Android

1. On the phone, open the newest release:
   `https://github.com/RidhuanDEV/Mu-syr-ic/releases/latest/download/Musyric-android.apk`
2. Download `Musyric-android.apk` and open it. Android asks to allow installs from your browser: allow it
   for this install.
3. Open Musyric, choose **Create account**, enter your email, a password (8+ characters) and the invite
   code. Next time just **Sign in**.

**Updates:** download the same link again and install it over the app. Your songs and sign-in stay.

## iPhone (built on a Mac with Xcode, free Apple ID)

There is no App Store build. A friend with a Mac can install it on their own iPhone:

1. Install [Xcode](https://apps.apple.com/app/xcode/id497799835), [Rust](https://rustup.rs),
   [Node.js 20+](https://nodejs.org) and pnpm (`npm install -g pnpm`).
2. In a terminal:
   ```sh
   git clone https://github.com/RidhuanDEV/Mu-syr-ic.git
   cd Mu-syr-ic/desktop
   pnpm install
   rustup target add aarch64-apple-ios
   pnpm tauri ios init
   pnpm tauri ios build --open
   ```
3. Xcode opens the project. In **Signing & Capabilities**, pick your Apple ID as the team (add it under
   Xcode > Settings > Accounts). If Xcode says the bundle identifier is taken, change `identifier` in
   `src-tauri/tauri.ios.conf.json` to something of your own, e.g. `com.yourname.musyric`, and run step 2's
   last command again.
4. Connect the iPhone with a cable, turn on **Developer Mode** (Settings > Privacy & Security), choose the
   iPhone in Xcode's device menu and press **Run**.
5. On the iPhone: Settings > General > VPN & Device Management > trust your Apple ID.

With a free Apple ID the app stops opening after **7 days**; connect the phone and press Run again
(songs stay). To update, `git pull` in `Mu-syr-ic` and repeat steps 2 and 4.

## Mac desktop app

```sh
git clone https://github.com/RidhuanDEV/Mu-syr-ic.git
cd Mu-syr-ic/desktop
pnpm install
pnpm tauri build --features server-mode
```

The app is in `src-tauri/target/release/bundle/macos/Musyric.app` (and a `.dmg` next to it). Because it is
not signed by Apple, open it the first time with right-click > **Open**. To update, `git pull` and build
again.

## Where things are kept

- Songs, covers and lyrics: the app's own storage (removed when the app is uninstalled).
- Sign-in: the app keeps a refresh token in its own storage; your password is never saved. **Sign out** in
  Settings ends the session on the server too.
