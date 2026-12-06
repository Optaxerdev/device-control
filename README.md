# Device Control (Phase 1)

Control your Windows PCs and laptops from a website hosted free on GitHub Pages:
**lock, sleep, hibernate, restart, shut down, log off**, plus live status
(online/offline, CPU, RAM, disk, battery, IP, logged-in user).

```
[Website on GitHub Pages] → [Supabase (login + database)] ← [Agent on each PC]
```

## Folders

| Folder | What it is |
|---|---|
| `supabase/schema.sql` | Database tables, security rules, and functions. Run once. |
| `agent/` | Windows agent (Python → single `.exe`) and the install/uninstall scripts |
| `web/` | The dashboard website (served by GitHub Pages) |
| `.github/workflows/pages.yml` | Auto-deploys `web/` to GitHub Pages on every push |

---

## Setup (about 20 minutes)

### 1. Supabase (free)
1. Create an account at <https://supabase.com> and click **New project**. Choose a strong database password.
2. Go to **SQL Editor → New query**, paste all of `supabase/schema.sql`, and click **Run**. It should say "Success".
3. Go to **Authentication → Users → Add user → Create new user**. Enter your email and a strong password, and tick **Auto Confirm User**.
4. Go to **Authentication → Sign In / Providers**. Turn **off** "Allow new users to sign up", so nobody else can create an account.
5. Go to **Project Settings → API Keys** and copy:
   - the **Project URL** (`https://xxxx.supabase.co`)
   - the **anon** key (legacy tab) or the **publishable** key (`sb_publishable_…`)

   ⚠️ Never use the `service_role` / secret key anywhere in this project.

### 2. Website (GitHub Pages, free)
1. Put your URL and anon key in `web/config.js`.
2. Create a GitHub repository (it can be private if you have GitHub Pro; otherwise it must be public, which is fine because no secrets are in it).
3. Push this folder to the `main` branch.
4. In the repo, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
5. Wait about 1 minute (watch the **Actions** tab). Your site will be at `https://<your-username>.github.io/<repo-name>/`.
6. Open it, sign in, and scan the QR code to turn on 2FA. 2FA is required: the database refuses every request without it.

### 3. Agent (on each PC/laptop)
1. On your PC, build the agent once:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\agent\build.ps1
   ```
   This creates `agent\dist\` containing `DeviceControlAgent.exe` and the install scripts.
2. On the website, click **+ Add device**, give it a name, and copy the **install command** it shows. The token is shown only once.
3. Copy the `dist` folder to that device (USB stick, cloud drive, etc.).
4. On that device, open **PowerShell as Administrator**, `cd` into the folder, and paste the install command.
5. The installer runs a self-test, then registers a startup task. Within a few seconds the device shows **Online** on the website.

Repeat steps 2–4 for each device.

---

## How it works / security

- **2FA required**: every database rule checks that you signed in with 2FA (`aal2`).
- **Signups are off**, so only your account exists.
- **Per-device tokens**: each agent has its own random 256-bit token. Only a SHA-256 hash is stored in the database. If a laptop is stolen, click **New token** on its card; the old token stops working immediately.
- **Fixed list of actions**: the agent can only run the 7 built-in actions. The website cannot send arbitrary commands, so even someone who got into your account cannot run programs on your PCs.
- **Commands expire after 60 seconds**, so a PC that was offline won't suddenly shut down hours later when it comes back.
- **Audit log**: every command sent, completed, or failed is recorded and shown under *Activity*.
- The token on each PC is stored in `C:\ProgramData\DeviceControl\config.json`, readable only by SYSTEM and Administrators.
- The agent runs at boot as SYSTEM, so it also works at the Windows login screen.

## Actions

| Action | What happens on the PC |
|---|---|
| Lock | Goes to the lock screen. Apps keep running. |
| Sleep | Sleeps. Network drops until someone wakes it. |
| Hibernate | Hibernates. Needs hibernation enabled (`powercfg /h on`). |
| Restart / Shut down | 10-second warning, then restarts or shuts down. **Cancel shutdown** stops it during those 10 seconds. |
| Log off | Signs the user out. **Unsaved work is lost.** |

Turning a PC **on** remotely (Wake-on-LAN) is Phase 2.

## Troubleshooting

- **Device stays Offline**: check `C:\ProgramData\DeviceControl\agent.log` on that PC, or run
  `C:\ProgramData\DeviceControl\DeviceControlAgent.exe --selftest` in an Admin PowerShell.
- **"invalid device credentials"**: the token was replaced or mistyped. Re-run the installer with the current token.
- **Lock does nothing**: on Windows **Home** editions, `tsdiscon` may be missing. Tell me and I'll add a fallback.
- **Windows Defender / SmartScreen warns about the exe**: this is normal for unsigned PyInstaller builds you made yourself.
- **Uninstall**: run `uninstall-agent.ps1` as Administrator on the PC, then click **Remove** on the website.
