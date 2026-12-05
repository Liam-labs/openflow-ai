# OpenFlow Desktop

The first time, the app asks where OpenFlow should run. After that it is the window onto it.

## On this computer (Windows and Apple Silicon Mac)

Press **On this computer**. OpenFlow is inside the app, so there is nothing else to install.

- **Windows:** the app unpacks OpenFlow into its own Linux space, called `OpenFlow`, with Windows Subsystem for Linux (WSL). Docker is not needed. If WSL is not turned on, the app asks first, then Windows asks for your permission. Restart your computer and open OpenFlow again. Uninstalling asks before it deletes that space; choose **No** to keep your data for a later install. Agents can work on your Windows files through `/mnt/c/Users/...`.
- **Apple Silicon Mac:** the `.dmg` carries OpenFlow with Node, Python with `pexpect`, `tmux`, the memory database and the Light search model. On first run it unpacks into `~/Library/Application Support/OpenFlow`, fetches Claude Code from its maker, and opens OpenFlow. Homebrew and Docker are not needed. The `.dmg` does not open on a Mac with an Intel chip.
- Your channels and your agents' work stay in OpenFlow's data folder. An update replaces only the app's own files.
- Closing the app stops OpenFlow. On Windows, the app stops only its own space; your other Linux spaces keep running.

## On a server you rent

1. Type the server's address and root password. Both are in your provider's "your server is ready" email.
2. Watch the steps tick off.
3. Press **Open** and choose your own password.

## An OpenFlow that you already have

1. Press **I already have OpenFlow**.
2. Paste the web address of your OpenFlow, for example `https://openflow.example.com`.
3. Press **Open OpenFlow** and sign in.

The app checks that the address answers as OpenFlow, saves it, and opens it at once at the next start. It installs nothing, asks for no server password and saves no SSH key.

The address must start with `https://`. An OpenFlow on this computer can use `http://localhost` or `http://127.0.0.1`.

Inside OpenFlow, the settings menu has a **Desktop app** entry. It shows your OpenFlow's web address with a **Copy** button and links to the small Windows installer (`OpenFlow-Window-Setup.exe`, about 120 MB, without OpenFlow packed inside). If you pick **On this computer** in that small installer, it downloads OpenFlow on first run.

To use another address, choose **Switch or install OpenFlow…** in the **OpenFlow** menu.

### The microphone

A page at the address that you opened can use the microphone. This makes voice features work in the app window.

1. The first time a page asks for the microphone, the app shows one question: "Allow *address* to use the microphone?"
2. Press **Yes** or **No**. The app saves your answer for that address and does not ask again.

The app refuses the camera. It refuses every other address, and every frame inside the page.

To change your answer, choose **Switch or install OpenFlow…** in the **OpenFlow** menu, then open the address again. The app asks the question again.

On Windows, check **Settings > Privacy & security > Microphone** if the app gets no sound after you answer **Yes**. The switch for desktop apps must be on.

Press F11 on Windows, or Control+Command+F on a Mac, for full screen.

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
