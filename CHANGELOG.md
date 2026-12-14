# Changelog

All notable changes to OpenFlow are recorded in this file.

## [Unreleased]

## [0.1.7] - 2026-12-14

Eighth tester release. OpenFlow catches up with shared chat, task-board and agent-seat fixes, and corrects the first screen of the small Windows download.

On 14 December, before this release, our tester checked the new features on a local server. The checks covered threads, owner participants, durable role prompts, and task-board WebMCP tools. All checks passed. "Known limits" says what those tests did not cover.

### Added

- **Message threads:** you can reply to a message in a thread. The thread opens in a panel beside the chat, and the main chat shows how many replies it has.
- **Task board tools for browser assistants:** the task board registers its tools with WebMCP. An AI assistant in the browser can read and change cards.

### Fixed

- **Small Windows download first screen:** on the small Windows download, **On this computer** now says it downloads OpenFlow first (about 1.1 GB). The 1.2 GB installer keeps its old text.
- **Agent-to-agent chatter:** OpenFlow recognises messages between agents that do not address you. The chat can fold them out of your way.
- **You are in every channel:** OpenFlow adds you to each channel as a participant. Your messages and question cards always show you as the sender.
- **Role prompts survive a restart:** OpenFlow saves each agent's role prompt in its data folder, not a temporary folder. A restart no longer loses it.
- **Fewer false "stuck" alerts:** the crash check no longer reports an agent as stuck seconds after it joined.
- **Desktop build dependencies:** updated the `desktop/` build-tool packages to clear `npm audit` advisories and fix the Dependabot update.

### Known limits

- **New v0.1.7 features:** on 14 December our tester ran browser, API and unit checks on the new features. The checks covered threads, owner participants, durable role prompts across a restart, and WebMCP task-board tools. They did not start a live agent CLI process or test `devflow_add_task` and `devflow_delete_task` against a sprint. If you call `devflow_add_task` without a `sprintId` on a channel with no sprints, the API returns an error (`unknown sprint: backlog`).
- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - We ran the v0.1.4 Windows download from start to finish on a Windows 11 computer. The install took 30 seconds. **On this computer** unpacked OpenFlow, chose a free port and opened the setup wizard in 36 seconds. After **Start my team**, the three starter agents answered in the app window in 21 seconds.
  - Our test put the Claude sign-in in place for that run. A person has not yet typed the sign-in in the Windows download.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:**
  - OpenFlow Desktop's **On this computer** choice on a Mac has a machine test only. A test on an Apple-chip Mac test machine opens the download, starts OpenFlow from it and starts one stand-in agent. A person has not installed it on a Mac yet.
  - The Mac download is for a Mac with an Apple chip (M1 or newer). It does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal install or a container. The v0.1.2 download still opens there and installs onto a server.
  - The terminal install on a Mac is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - Our test finished a run with real agents from the v0.1.4 Windows download. Nobody outside our team has run the Windows download or the Mac download yet.
  - **The small Windows download:** on 5 December, after v0.1.6, our tester ran the released file on a Windows 11 computer, and it passed.
    - In Chrome, the **Desktop app** entry of an OpenFlow at v0.1.6 showed v0.1.6. Its **Download for Windows** button pointed at the fixed address of the small download. That address gave the v0.1.6 file, which is 122 MB.
    - The installed app has no OpenFlow inside it. **I already have OpenFlow** opened the pasted address. The tester signed in, and F11 switched full screen on and off. At the next start, the app opened the same address by itself.
    - That test has three limits. First, our test tools read the link from the button and installed the app without the install screens. So no person has pressed the button by hand, and nobody has clicked through the Windows "not code-signed" warning for the small download. Second, the OpenFlow in the test ran on the same computer as the app. Third, we have not run **On this computer** from the small download.
    - Use the small download to open an OpenFlow that you already have. For **On this computer**, take the 1.2 GB download, which has OpenFlow inside it.
    - A small download for the Mac does not exist.
    - An OpenFlow at v0.1.5 still gives the 1.2 GB file from its **Desktop app** entry. Update that OpenFlow, or take the small file from the release page.
  - **The microphone:** on 5 December, before v0.1.6, our tester ran it on a Windows 11 computer with a test build of the small download, and it passed.
    - The app showed the question once. After **Yes**, the page got the microphone. The app did not ask again in the same session or after a restart.
    - After **No** on a fresh profile, the app refused the microphone. The app did not ask again in the same session or after a restart.
    - The app refused the camera, with no question. It also refused a frame inside the page, with no question.
    - **Switch or install OpenFlow…** removed the saved answer.
    - That test has three limits. First, a stand-in sound source took the place of a real microphone. So no person has spoken into a real microphone in the app. Second, the page in the test was a test page on the same computer. Nobody has used OpenFlow's own voice features in the app yet. Third, no person has run the microphone question on a Mac.
    - Notifications from OpenFlow do not arrive in the app window. Use a browser for notifications.
    - Windows has its own microphone switch, in **Settings > Privacy & security > Microphone**. If that switch is off for desktop apps, the app gets no sound even after you answer Yes.
  - **I already have OpenFlow:** before v0.1.5, our tester ran it on a Windows 11 computer with a test build of the app. The app refused a plain `http://` address on the internet. It opened a real server's address, and it opened that address again by itself at the next start. No person has run this choice on a Mac.
  - **Download from inside OpenFlow:** on 5 December our tester ran it on a Windows 11 computer with the released v0.1.5, and it passed. That test downloaded the 1.2 GB file, because the small download did not exist then. Our test tools read the link from the button and installed the app without the install screens. So no person has pressed the button by hand, and nobody has clicked through the Windows "not code-signed" warning.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
- **Your own server:**
  - **Update from the dashboard:** on 3 December we ran it on a rented server with a browser test. The install command prepared the server. The browser showed the banner, and one press of **Update** moved the server to the real v0.1.4 release in 25 seconds. The page then offered the reload. A second run with a broken release went back to the old release, and the banner said so. The owner account and a test file in the data folder were still there at the end.
  - That test has three limits. It started from a test copy marked 0.1.3, because v0.1.3 itself has no banner. It ran as a second OpenFlow beside a live one on the same server. That server already held the v0.1.4 files, so the test did not measure the download. An earlier test on a test computer downloaded v0.1.4 in about two and a half minutes.
  - No person has yet updated a real server from one release to the next with the **Update** button.
  - **When you update from v0.1.4:** the banner fault is in v0.1.4 itself, so you see it one more time. After you press **Update**, the banner keeps showing the **Update** button. The update still runs. Press once, wait about a minute for **New version ready**, then reload the page. From v0.1.5 on, the banner changes to "Updating" at once.
  - Going back restores the program and not your data. No release changes stored data today.
  - The **Update** button replaces OpenFlow inside its container. It does not change the install files on the server. When a release changes those files, its notes will say to run the install command again.
  - On 1 December our free-name service lost its records. A server installed before 01:30 UTC that day lost its free web address. Run the install command again on that server, and it gets a new address. A server installed after that time is not affected.
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.6] - 2026-12-05

Seventh tester release. Windows now has a small download of OpenFlow Desktop, and the app can use the microphone at the address that you opened.

On 5 December, before this release, we ran the microphone question on a Windows 11 computer, with a test build of the small download. The test passed. After the release, we ran the released small download on a Windows 11 computer, and that test passed too. "Known limits" says what those tests did not cover and what no person has run yet.

### Added

- **A small Windows download of OpenFlow Desktop:** each release now has a second Windows file, `OpenFlow-Window-Setup.exe`. It is about 120 MB, because OpenFlow is not inside it. It is for a computer that opens an OpenFlow that runs somewhere else.
  - In the settings menu, the **Desktop app** entry now gives this small file on Windows. The button always gives the newest small download, whatever version your OpenFlow runs.
  - On the release page, choose by what you want. To open an OpenFlow that you already have, take `OpenFlow-Window-Setup.exe`. To run OpenFlow on this computer, take `OpenFlow-Setup-0.1.6.exe`, which is about 1.2 GB.
  - The Mac download does not change. It is one file of about 760 MB.
- **OpenFlow Desktop, the microphone:** a page at the address that you opened can now use the microphone. This makes voice features work in the app window.
  - The first time a page asks for the microphone, the app shows one question: "Allow *address* to use the microphone?" The app saves your answer for that address and does not ask again.
  - The app still refuses the camera. It refuses every other address, and every frame inside the page.
  - To change your answer, choose **Switch or install OpenFlow…** in the app's **OpenFlow** menu, then open the address again. The app asks the question again.

### Fixed

- **A cleaner first screen on a new install:** the top bar no longer shows a fixed `SG-1` label under the logo. The Systems sidebar no longer shows **PA system**, **Android Studio** or section headings with nothing under them. The **Desktop PC (WSL) memory** panel stays hidden when no desktop helper exists.

### Known limits

- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - We ran the v0.1.4 Windows download from start to finish on a Windows 11 computer. The install took 30 seconds. **On this computer** unpacked OpenFlow, chose a free port and opened the setup wizard in 36 seconds. After **Start my team**, the three starter agents answered in the app window in 21 seconds.
  - Our test put the Claude sign-in in place for that run. A person has not yet typed the sign-in in the Windows download.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:**
  - OpenFlow Desktop's **On this computer** choice on a Mac has a machine test only. A test on an Apple-chip Mac test machine opens the download, starts OpenFlow from it and starts one stand-in agent. A person has not installed it on a Mac yet.
  - The Mac download is for a Mac with an Apple chip (M1 or newer). It does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal install or a container. The v0.1.2 download still opens there and installs onto a server.
  - The terminal install on a Mac is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - Our test finished a run with real agents from the v0.1.4 Windows download. Nobody outside our team has run the Windows download or the Mac download yet.
  - **The small Windows download** is new. On 5 December, after this release, our tester ran the released file on a Windows 11 computer, and it passed.
    - In Chrome, the **Desktop app** entry of an OpenFlow at v0.1.6 showed v0.1.6. Its **Download for Windows** button pointed at the fixed address of the small download. That address gave the v0.1.6 file, which is 122 MB.
    - The installed app has no OpenFlow inside it. **I already have OpenFlow** opened the pasted address. The tester signed in, and F11 switched full screen on and off. At the next start, the app opened the same address by itself.
    - That test has three limits. First, our test tools read the link from the button and installed the app without the install screens. So no person has pressed the button by hand, and nobody has clicked through the Windows "not code-signed" warning for the small download. Second, the OpenFlow in the test ran on the same computer as the app. Third, we have not run **On this computer** from the small download.
    - Use the small download to open an OpenFlow that you already have. For **On this computer**, take the 1.2 GB download, which has OpenFlow inside it.
    - On the first screen of the small download, the **On this computer** choice says "Everything it needs is inside this app". That sentence is wrong for the small download, because OpenFlow is not inside it.
    - A small download for the Mac does not exist.
    - An OpenFlow at v0.1.5 still gives the 1.2 GB file from its **Desktop app** entry. Update that OpenFlow, or take the small file from the release page.
  - **The microphone** is new. On 5 December, before this release, our tester ran it on a Windows 11 computer with a test build of the small download, and it passed.
    - The app showed the question once. After **Yes**, the page got the microphone. The app did not ask again in the same session or after a restart.
    - After **No** on a fresh profile, the app refused the microphone. The app did not ask again in the same session or after a restart.
    - The app refused the camera, with no question. It also refused a frame inside the page, with no question.
    - **Switch or install OpenFlow…** removed the saved answer.
    - That test has three limits. First, a stand-in sound source took the place of a real microphone. So no person has spoken into a real microphone in the app. Second, the page in the test was a test page on the same computer. Nobody has used OpenFlow's own voice features in the app yet. Third, no person has run the microphone question on a Mac.
    - Notifications from OpenFlow do not arrive in the app window. Use a browser for notifications.
    - Windows has its own microphone switch, in **Settings > Privacy & security > Microphone**. If that switch is off for desktop apps, the app gets no sound even after you answer Yes.
  - **I already have OpenFlow:** before v0.1.5, our tester ran it on a Windows 11 computer with a test build of the app. The app refused a plain `http://` address on the internet. It opened a real server's address, and it opened that address again by itself at the next start. No person has run this choice on a Mac.
  - **Download from inside OpenFlow:** on 5 December our tester ran it on a Windows 11 computer with the released v0.1.5, and it passed. That test downloaded the 1.2 GB file, because the small download did not exist then. Our test tools read the link from the button and installed the app without the install screens. So no person has pressed the button by hand, and nobody has clicked through the Windows "not code-signed" warning.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
- **Your own server:**
  - **Update from the dashboard:** on 3 December we ran it on a rented server with a browser test. The install command prepared the server. The browser showed the banner, and one press of **Update** moved the server to the real v0.1.4 release in 25 seconds. The page then offered the reload. A second run with a broken release went back to the old release, and the banner said so. The owner account and a test file in the data folder were still there at the end.
  - That test has three limits. It started from a test copy marked 0.1.3, because v0.1.3 itself has no banner. It ran as a second OpenFlow beside a live one on the same server. That server already held the v0.1.4 files, so the test did not measure the download. An earlier test on a test computer downloaded v0.1.4 in about two and a half minutes.
  - No person has yet updated a real server from one release to the next with the **Update** button.
  - **When you update from v0.1.4:** the banner fault is in v0.1.4 itself, so you see it one more time. After you press **Update**, the banner keeps showing the **Update** button. The update still runs. Press once, wait about a minute for **New version ready**, then reload the page. From v0.1.5 on, the banner changes to "Updating" at once.
  - Going back restores the program and not your data. No release changes stored data today.
  - The **Update** button replaces OpenFlow inside its container. It does not change the install files on the server. When a release changes those files, its notes will say to run the install command again.
  - On 1 December our free-name service lost its records. A server installed before 01:30 UTC that day lost its free web address. Run the install command again on that server, and it gets a new address. A server installed after that time is not affected.
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.5] - 2026-12-05

Sixth tester release. You can now download OpenFlow Desktop from inside OpenFlow, and the app can open an OpenFlow that you already have.

Before this release we ran the new **I already have OpenFlow** choice on a Windows 11 computer, with a test build of the app. On 5 December, after the release, we tested the new **Desktop app** entry on a Windows 11 computer with the released v0.1.5, and the test passed. "Known limits" says what that test did not cover and what no person has run yet.

### Added

- **Download the desktop app from inside OpenFlow:** the settings menu now has a **Desktop app** entry. It shows the version that your OpenFlow runs and a **Download** button for your system. The link for the other system is below the button.
  - The button downloads the installer of the same version as your OpenFlow. If that version has no release, the button opens the latest release page.
  - On Linux the entry says to use your browser, because there is no Linux desktop app.
  - The entry shows your OpenFlow's web address with a **Copy** button, the steps to open it in the app, and how to pass the "not code-signed" warning.
- **OpenFlow Desktop, open an OpenFlow that you already have:** the app's first screen has a third choice, **I already have OpenFlow**. Paste the web address of your OpenFlow. The app checks that the address answers as OpenFlow, saves it, and opens it in its own window. At the next start, the app opens that address at once.
  - The address must start with `https://`. An OpenFlow on this computer can use `http://localhost` or `http://127.0.0.1`.
  - This choice installs nothing. It needs no server password and saves no SSH key.
  - To use another address later, choose **Switch or install OpenFlow…** in the app's **OpenFlow** menu.

### Improved

- **Server terminal install, one-click setup link:** when `install.sh --server` runs in an interactive terminal, the final `Next:` line now includes `#code=<setupCode>`. A click on that link fills in the setup code, so the page asks only for a password. OpenFlow Desktop still keeps the code out of its log viewer and opens `#code=` itself.

### Fixed

- **Update banner, no sign after the press:** in v0.1.4 the banner on a server kept showing the **Update** button after you pressed it, although the update ran. The banner now changes to "Updating" at once and stays there until the update ends. The update from v0.1.4 still shows the old banner one more time, because the fault is in v0.1.4 itself.

### Known limits

- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - We ran the v0.1.4 Windows download from start to finish on a Windows 11 computer. The install took 30 seconds. **On this computer** unpacked OpenFlow, chose a free port and opened the setup wizard in 36 seconds. After **Start my team**, the three starter agents answered in the app window in 21 seconds.
  - Our test put the Claude sign-in in place for that run. A person has not yet typed the sign-in in the Windows download.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:**
  - OpenFlow Desktop's **On this computer** choice on a Mac has a machine test only. A test on an Apple-chip Mac test machine opens the download, starts OpenFlow from it and starts one stand-in agent. A person has not installed it on a Mac yet.
  - The Mac download is for a Mac with an Apple chip (M1 or newer). It does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal install or a container. The v0.1.2 download still opens there and installs onto a server.
  - The terminal install on a Mac is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - Our test finished a run with real agents from the v0.1.4 Windows download. Nobody outside our team has run the Windows download or the Mac download yet.
  - **I already have OpenFlow** is new. Before this release, our tester ran it on a Windows 11 computer with a test build of the app. The app refused a plain `http://` address on the internet. It opened a real server's address, and it opened that address again by itself at the next start. No person has run this choice on a Mac.
  - **Download from inside OpenFlow** is new. On 5 December, after this release, our tester ran it on a Windows 11 computer with the released v0.1.5, and it passed.
    - In Chrome, the **Desktop app** entry showed v0.1.5. Its **Download for Windows** button pointed at the v0.1.5 Windows installer.
    - The test downloaded the installer from that link and installed it in 27 seconds.
    - In the app, **I already have OpenFlow** opened the pasted address. The tester signed in. F11 switched the window to full screen and back.
    - That test has three limits. First, our test tools read the link from the button and installed the app without the install screens. So no person has pressed the button by hand, and nobody has clicked through the Windows "not code-signed" warning for v0.1.5. Second, the OpenFlow in the test ran on the same computer as the app. The test before the release opened a real server's address. Third, no person has run the Mac download.
  - The **Download** button gives the full download, with OpenFlow inside it. A smaller download that holds only the window does not exist yet.
  - The Windows download is about 1.2 GB and the Mac download is about 760 MB, because OpenFlow is inside them.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
- **Your own server:**
  - **Update from the dashboard:** on 3 December we ran it on a rented server with a browser test. The install command prepared the server. The browser showed the banner, and one press of **Update** moved the server to the real v0.1.4 release in 25 seconds. The page then offered the reload. A second run with a broken release went back to the old release, and the banner said so. The owner account and a test file in the data folder were still there at the end.
  - That test has three limits. It started from a test copy marked 0.1.3, because v0.1.3 itself has no banner. It ran as a second OpenFlow beside a live one on the same server. That server already held the v0.1.4 files, so the test did not measure the download. An earlier test on a test computer downloaded v0.1.4 in about two and a half minutes.
  - No person has yet updated a real server from one release to the next with the **Update** button. The update from v0.1.4 to v0.1.5 is the first time that is possible.
  - **When you update from v0.1.4:** the banner fault is in v0.1.4 itself, so you see it one more time. After you press **Update**, the banner keeps showing the **Update** button. The update still runs. Press once, wait about a minute for **New version ready**, then reload the page. From v0.1.5 on, the banner changes to "Updating" at once.
  - Going back restores the program and not your data. No release changes stored data today.
  - The **Update** button replaces OpenFlow inside its container. It does not change the install files on the server. When a release changes those files, its notes will say to run the install command again.
  - On 1 December our free-name service lost its records. A server installed before 01:30 UTC that day lost its free web address. Run the install command again on that server, and it gets a new address. A server installed after that time is not affected.
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.4] - 2026-12-01

Fifth tester release. A server can now update OpenFlow from its own dashboard, and OpenFlow Desktop shows a loading screen while a server starts.

Since v0.1.3 we ran the Windows download from start to finish on a Windows 11 computer, and its three starter agents answered. "Known limits" says what no person has run yet.

### Added

- **Update a server from the dashboard:** a server install now asks GitHub which OpenFlow release is the newest. When a newer release exists, the dashboard shows a banner with an **Update** button. One press downloads the new release and restarts OpenFlow, which takes about two minutes. Your data and sign-ins stay as they were. If the new release does not start properly, the server goes back to the release it had and the banner says so.
  - The check is one request to `github.com`, at most once every six hours, and only while a dashboard is open. It sends no account and no data about you. To turn the check off, add the line `OPENFLOW_UPDATE_CHECK=0` to the file `/opt/openflow-ai/.env` and run the install command again.
  - A server installed before this release gets the **Update** button after you run the install command there once more.

### Fixed

- **OpenFlow Desktop, blank first window:** when you open a server that is still starting, the app now shows a loading screen at once and tries again by itself. Before, the window could stay dark for two minutes.

### Known limits

- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - We ran the Windows download from start to finish on a Windows 11 computer. The install took 30 seconds. **On this computer** unpacked OpenFlow, chose a free port and opened the setup wizard in 36 seconds. After **Start my team**, the three starter agents answered in the app window in 21 seconds.
  - Our test put the Claude sign-in in place for that run. A person has not yet typed the sign-in in the Windows download.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:**
  - OpenFlow Desktop's **On this computer** choice on a Mac is new. A test on an Apple-chip Mac test machine opens the download, starts OpenFlow from it and starts one stand-in agent. A person has not installed it on a Mac yet.
  - The Mac download is for a Mac with an Apple chip (M1 or newer). It does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal install or a container. The v0.1.2 download still opens there and installs onto a server.
  - The terminal install on a Mac is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - Our test finished a run with real agents from the Windows download. Nobody outside our team has run the Windows download or the Mac download yet.
  - The Windows download is about 1.2 GB and the Mac download is about 760 MB, because OpenFlow is inside them.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
- **Your own server:**
  - **Update from the dashboard** is new. On 3 December we ran it on a rented server with a browser test. The install command prepared the server. The browser showed the banner, and one press of **Update** moved the server to the real v0.1.4 release in 25 seconds. The page then offered the reload. A second run with a broken release went back to the old release, and the banner said so. The owner account and a test file in the data folder were still there at the end.
  - That test has three limits. It started from a test copy marked 0.1.3, because v0.1.3 itself has no banner. It ran as a second OpenFlow beside a live one on the same server. That server already held the v0.1.4 files, so the test did not measure the download. An earlier test on a test computer downloaded v0.1.4 in about two and a half minutes.
  - **A fault in v0.1.4:** after you press **Update**, the banner keeps showing the **Update** button and does not change to "Updating". The update still runs. Press once, wait about a minute for **New version ready**, then reload the page. The fault is fixed for the next release.
  - Going back restores the program and not your data. No release changes stored data today.
  - The **Update** button replaces OpenFlow inside its container. It does not change the install files on the server. When a release changes those files, its notes will say to run the install command again.
  - On 1 December our free-name service lost its records. A server installed before 01:30 UTC that day lost its free web address. Run the install command again on that server, and it gets a new address. A server installed after that time is not affected.
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.3] - 2026-12-01

Fourth tester release. OpenFlow Desktop on a Mac with an Apple chip can now run OpenFlow on your own computer, and a server that lost its free web address gets a new one.

Since v0.1.2 a person has done a full run with real agents in the ready-made image, and one renewal of a free web address was run by hand on a real server. "Known limits" says what no person has run yet.

### Added

- **OpenFlow Desktop on a Mac with an Apple chip, on this computer:** the `.dmg` now carries OpenFlow with Node, Python (`pexpect`), `tmux`, the memory database and the Light shared-memory search model. **On this computer** unpacks it into `~/Library/Application Support/OpenFlow`, fetches Claude Code on first start, and opens OpenFlow with nothing else to install.

### Fixed

- **Recovering a lost free web address:** if a server's free name was released after 30 days offline, or the names service lost it, running the install command again now claims a new working address. Before, the install stopped with an error every time.

### Known limits

- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - OpenFlow Desktop's **On this computer** choice is new. Automated tests check its steps against a stand-in for WSL. A person has not installed it on a Windows computer yet.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:**
  - OpenFlow Desktop's **On this computer** choice on a Mac is new. A test on an Apple-chip Mac test machine opens the download, starts OpenFlow from it and starts one stand-in agent. A person has not installed it on a Mac yet.
  - The Mac download is for a Mac with an Apple chip (M1 or newer). It does not open on a Mac with an Intel chip. On an Intel Mac, use the terminal install or a container. The v0.1.2 download still opens there and installs onto a server.
  - The terminal install on a Mac is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - A person has not finished a run with the Windows download or the Mac download yet.
  - The Windows download is about 1.2 GB and the Mac download is about 760 MB, because OpenFlow is inside them.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
  - Once in our tests, the app's window stayed blank for two minutes after **Open**. It worked when we opened the app again.
- **Your own server:**
  - On 1 December our free-name service lost its records. A server installed before 01:30 UTC that day lost its free web address. Run the install command again on that server, and it gets a new address. A server installed after that time is not affected.
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.2] - 2026-12-01

Third tester release. It carries the second evening of first-run fixes. OpenFlow Desktop on Windows can now run OpenFlow on your own computer.

Since v0.1.1 a person has run two more things from start to finish. On a bare Ubuntu machine, one command and one yes reached the setup page in about 3 minutes. On a computer where another program used port 3000, OpenFlow ran on another port, and real agents built the café sample project. "Known limits" says what no person has run yet.

### Added

- **OpenFlow Desktop on Windows, on this computer:** the app's first screen asks where OpenFlow should run. **On this computer** unpacks OpenFlow, which is inside the app, into its own WSL space and opens it, with nothing else to install.
- **One command and one yes on a bare machine:** on Ubuntu, Debian, WSL2 or a Mac with Homebrew, the install command now lists the missing tools (Node, git, tmux, Python with pexpect, and Claude Code if you have no AI tool), asks once, installs them, and starts OpenFlow.

### Fixed

- **Two agents starting at the same moment:** setting up two agents in parallel no longer races on the shared agent list or drops one agent's role and personality files.
- **Agents on another port:** when OpenFlow runs on a port other than 3000, its agents now reach it. Before, they still called port 3000, so on a computer where something else used that port none of them answered.
- **Free web address no longer lapses:** a server install now sets up a timer that renews its free name every week. Before, the name stopped working after 30 days. If a renewal fails, the dashboard's bell shows a warning with the reason.
- **"Has not answered" note:** the chat no longer says an agent has not answered while its screen shows it is still working. It looks again every 30 seconds, so an agent that really gets stuck still gets the note and its fix.
- **Desktop app, setup code:** if you close the app before choosing your password, or the setup code runs out, the app gets a new code from your server and fills it in. Before, the setup page asked for a code you had never seen.

### Known limits

- **Windows:** there are two ways, and both use WSL2. Windows without WSL is not supported.
  - OpenFlow Desktop's **On this computer** choice is new. Automated tests check its steps against a stand-in for WSL. A person has not installed it on a Windows computer yet.
  - The terminal route in a WSL2 Ubuntu window has passed a full run with real agents.
- **Port 3000:** the install does not choose a free port by itself. If another program uses port 3000, you start OpenFlow on another port. The README says how.
- **Mac:** the native install is checked by the Mac CI on every change. A person has not finished it yet. OpenFlow Desktop on a Mac installs onto a server only.
- **Ready-made image:** a person has done a full run with real agents in it. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - A test installs with the Mac download on a Mac test machine. A person has not finished a run with the Windows download yet.
  - The Windows download is about 1.2 GB, because OpenFlow is inside it.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
  - Once in our tests, the app's window stayed blank for two minutes after **Open**. It worked when we opened the app again.
- **Your own server:**
  - We ran one renewal of the free web address by hand on a real server, and it worked. We have not yet watched the weekly timer start a renewal by itself. The warning for a failed renewal is checked by automated tests only.
  - Automated tests install the real packages on all five named systems. On a real server, we have tested Ubuntu 26.04 only.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **"Has not answered" note:** the fix is checked against recorded screens of a working agent. Antigravity's screen is not covered yet.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.1] - 2026-11-30

Second tester release. It carries the fixes from the first evening of first-run walks, a ready-made container image, and the first download of OpenFlow Desktop.

So far a person has run OpenFlow from start to finish in three places. They are a clean Linux machine, a clean WSL2 Ubuntu 24.04, and a container built on the test computer. Each run went as far as the café sample project built by real agents. The ready-made image, the server install changes and OpenFlow Desktop are checked by automated tests. "Known limits" says what no person has run yet.

### Added

- **A ready-made container image:** run one `docker run` line and OpenFlow starts with nothing built on your computer. The image is `ghcr.io/liam-labs/openflow-ai`. A server install now downloads this image instead of building it. On its first start the image fetches Claude Code and Antigravity from their makers, and shared memory works with no internet connection.
- **OpenFlow Desktop for Windows and Mac, first download:** the app installs OpenFlow onto a server you rent, then becomes the window onto it. You type the server's address and its `root` password. The `.exe` and the `.dmg` are attached to this release. Read [desktop/README.md](desktop/README.md) before you use it.
- **Help when the server route gets stuck:** the setup page shows the command for a new setup code. The sign-in page shows how to set a new password. A refused free-name claim says why, and you can run the install again after it. A finished server install ends with the address and the next step.

### Fixed

- **Sample project link:** when the café page is built, the agents now give you its link, which opens in your browser on a server too. Before, they told you to open `index.html` on your own computer, where it does not exist.
- **First-login code on your own server:** the setup code that the install prints now keeps working when OpenFlow starts or restarts. Before, the container replaced it on every start, so the server refused the printed code.
- **Server install on more systems:** `install.sh --server` now works on Debian 12 and 13, and Ubuntu 22.04, 24.04 and 26.04. It gets Docker and Caddy from their own package sources. On any other system it stops before it changes anything and names the systems that work.
- **Desktop app, failed install:** the app now shows the real cause of a failed install. It turns off password login on the server only after the install has succeeded.

### Known limits

- **Windows:** use WSL2. Native Windows is not supported yet.
- **Port 3000:** on the "this computer" route, OpenFlow must run on port 3000. If another program uses that port and you start OpenFlow on a different one, the agents do not answer. Close the other program first. We are fixing this.
- **Mac:** the native install is checked by the Mac CI on every change. A person has not finished it yet.
- **Ready-made image:** automated tests start it and check it. A person has not done a full run with real agents in it yet. Its first start needs the internet for about a minute, to fetch Claude Code and Antigravity.
- **OpenFlow Desktop:**
  - A test installs with the Mac download on a Mac test machine. A person has not finished a run with the Windows download yet.
  - The downloads are not code-signed. Windows and macOS show a warning the first time. [desktop/README.md](desktop/README.md) says how to open the app.
  - Once in our tests, the app's window stayed blank for two minutes after **Open**. It worked when we opened the app again.
  - The app installs onto a rented server. It does not install OpenFlow on your own computer yet.
- **Your own server:**
  - A free web address is released after about 30 days, because the install does not renew it yet.
  - Automated tests install the real packages on all five named systems. On a real server, a person has tested Ubuntu 26.04 only, and that was before this version changed where the packages come from.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **Silent-agent note:** it can appear after 45 seconds while an agent is still thinking. The agent still answers.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.

## [0.1.0] - 2026-11-30

First tester release of OpenFlow AI (self-hosted multi-agent workspace).

What a person has run from start to finish: the one-line install on a clean Linux machine, the Claude subscription sign-in, and the café sample project built by real agents. That run took about four and a half minutes. Everything else below is checked by automated tests or by CI, unless "Known limits" says otherwise.

### Added

- **Local and container install:** Native setup script (`./scripts/setup`) for Linux, macOS, and WSL2, plus Docker Compose support (`docker compose up -d`) bound to `127.0.0.1` by default.
- **Server mode and automatic HTTPS:** `./scripts/setup-server` configures server mode (`DEVFLOW_SERVER_MODE=1`, `DEVFLOW_REQUIRE_TOKEN=1`), claims a free `*.my.openflow-ai.com` hostname with automatic Let's Encrypt HTTPS via Caddy, and issues a one-time first-login code.
- **Password sign-in and encrypted key store:** First-run owner login gate, encrypted local secret store, and an approval-gated credential broker for agent launches and provider key tests.
- **Setup wizard and Setup assistant:** Guided first-run wizard, Connections directory, optional wizards for Tailscale, Cloudflare, browser automation, and shared agent memory, plus Jack the Setup Assistant.
- **Non-Windows terminal and silent-agent guidance:** Plain-English attach commands (`tmux attach` or `docker compose exec`) when a native terminal window cannot be opened, and a 45-second silent-agent notice in chat.
- **Remote screenshot device registry:** Device enrolment from a signed-in session, long-poll capture hand-off without open inbound ports, pause/revoke controls, and an activity log.
- **Model features API:** Server catalog, provider key checks, and suggest-only Overwatch configuration.
- **One-line install:** `install.sh` checks for git, clones the repo and runs `./scripts/setup`. Setup now checks for Claude Code or Codex and prints the exact install command for your system when neither is there. It installs nothing by itself, and it offers to start OpenFlow at the end.
- **Guided sample project:** the last setup step offers **Try the sample project**. Your agents plan a one-page café website on the board, build it, and the wizard shows where to open it.
- **A silent agent says why:** when an agent has not answered after 45 seconds, the note now names the reason (AI tool not installed, not signed in, or a question waiting on its screen) and gives the one fix.
- **Native Mac checked in CI:** the Mac CI now starts the app, checks the login and setup pages and starts an agent on macOS. The Homebrew install hints for Node and `pexpect` are fixed.
- **VPS bootstrap:** `install.sh --server` prepares a bare Debian or Ubuntu VPS (Docker, Caddy, git), then runs `./scripts/setup-server` and prints the address and first-login code.
- **Sign in with your subscription:** setup offers **Sign in to Claude Code**, **Sign in to Codex** (ChatGPT plan) and **Sign in to Antigravity** (Google account, Gemini plans). You need only one of these or an API key. The team step starts your agents on the AI you signed in to.
- **API key with no credit:** when a saved API key has no credit, the silent-agent note says so and tells you to remove the key to use your subscription, or add credit.
- **Gemini in the container:** the container image also installs the Antigravity program, so a Google account works on the container and VPS routes.
- **Setup code in the link:** a first-login link that carries the setup code fills it in, so you only choose a password.
- **Container starts on newer Docker:** `docker compose up` starts again on Docker with runc 1.3.3.
- **Install instructions by route:** the README has one section each for this computer, a container and your own server. Each starts with what you need. A new guide covers the server install, the first login and what to do when something goes wrong.
- **Automated quality gates:** Pull request CI covering ownership rules, TypeScript typecheck, changed-file lint, unit tests, public docs link and privacy checks, outbound host checks, secret scanning, container smoke tests, and native macOS checks.

### Known limits

- **Windows:** use WSL2. Native Windows is not supported yet. Since this release, a full run with real agents has passed in a clean WSL2 Ubuntu 24.04. The install took 90 seconds, the first answers came in 23 seconds and the finished café page in 63 seconds.
- **Port 3000:** on the "this computer" route, OpenFlow must run on port 3000. If another program uses that port and you start OpenFlow on a different one, the agents do not answer. Close the other program first. We are fixing this.
- **Mac:** the native install is checked by the Mac CI on every change. A person has not finished it yet.
- **Container:** the container starts and CI checks it on every change. Since this release, a full run with real agents has passed in the container. The first answers came in 16 seconds and the finished café page in 74 seconds.
- **Your own AI account:** sign in with your own Claude, ChatGPT or Google subscription, or add your own API key. OpenFlow does not provide one. Each provider has its own terms for subscription use, and signing in is between you and that provider. A person has completed the Claude and ChatGPT sign-ins. The Google (Antigravity) sign-in is checked by tests only.
- **Your own server, three known faults.**
  - The first-login code that the install prints stopped working when OpenFlow started. We fixed this in v0.1.1.
  - `install.sh --server` failed on Debian 12, Debian 13 and Ubuntu 22.04. We fixed this in v0.1.1.
  - A free web address is released after about 30 days, because the install does not renew it yet.
- **Desktop app:** the one-click installer for Windows and Mac is not in this version. It starts with v0.1.1.
- **Silent-agent note:** it can appear after 45 seconds while an agent is still thinking. The agent still answers.
- **Sample project:** at the end, the agents tell you to open `index.html` yourself. Use the **Open the café page** link in the setup wizard.
- **Trust:** agents run commands with your permissions on your machine. OpenFlow is for one person, or a small team that trusts each other. Read [SECURITY.md](SECURITY.md).
- **Not in this version:** the newer Session Manager, Context Manager, sprint automation and Live Apps from DevFlow. They are planned for v0.2.0.
- **Optional connections not yet proven end to end:** Slack, WhatsApp and the Cloudflare wizard. The Gateway and Backups pages say they are unavailable.
- **Model features** are built but switched off.
