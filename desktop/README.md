# OpenFlow Desktop

One small app. The first time, it installs OpenFlow on your own VPS. After that it is the window onto it.

1. Type the server's address and root password. Both are in your provider's "your server is ready" email.
2. Watch the steps tick off.
3. Press **Open** and choose your own password.

## What it does with the root password

It uses the password for one connection. It makes a new SSH key, saves it on your computer, puts the public half on the server, and logs in again with the key alone. It then installs OpenFlow. Only when the install has worked does it turn off password login. If the install fails or the key does not work, password login stays on. The password is never saved.

After this, the key in the app is how this computer reaches the server over SSH. To get in another way, use your provider's web console, or add your own key first.

If you close the app before you choose your password, open it again. While your server has no login, the app uses its key to get a new setup code and fills it in. It does the same if a code runs out while the page is open.

If your OpenFlow does not answer, the app offers **Try again** and **Open in browser**.

The app remembers the server's SSH fingerprint and refuses to sign in if it changes.

The server needs Debian 12 or 13, or Ubuntu 22.04, 24.04 or 26.04, and you sign in as `root`.

## The downloads are not code-signed yet

- Windows shows "Windows protected your PC". Press **More info**, then **Run anyway**.
- macOS blocks the first open. Go to **System Settings > Privacy & Security** and press **Open Anyway**.

## Work on it

```
cd desktop
npm ci
npm test
npm start      # needs a desktop session
npm run dist   # builds the installer for the system you are on
```
