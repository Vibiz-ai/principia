# Set up Principia

Principia runs your Claude agents on a Linux server of your own. The agents keep working when your laptop is closed.
You talk to them from your phone, a browser or the Mac app.

```
phone / browser / Mac app  ──(encrypted)──>  relay  ──(encrypted)──>  your server (agents run here)
```

You need three things: a **relay**, a **server**, and **an app**. It takes about 15 minutes.

## 1. A relay

The relay links your devices to your server. It passes along encrypted messages it cannot read, so one relay can
serve many people.

- **On the Vibiz team:** use the team relay, `https://principia-relay-549042264640.europe-west8.run.app`.
- **Your own:** deploy `packages/relay` to Google Cloud Run (see [packages/relay/README.md](../packages/relay/README.md)).
  Any host that keeps WebSockets open works.

## 2. A server

Any Linux machine with systemd: Debian or Ubuntu, 2 CPUs and 8 GB of memory or more, with no ports open to the
internet. The server only connects out to the relay, so it needs no public IP.

<details>
<summary>Example: a Google Cloud VM with no public IP</summary>

```sh
gcloud compute instances create principia --zone europe-west8-b --machine-type e2-standard-2 \
  --image-family debian-12 --image-project debian-cloud --boot-disk-size 50GB --no-address
gcloud compute ssh principia --zone europe-west8-b --tunnel-through-iap
```

With no public IP, the VM needs Cloud NAT to reach the internet.
</details>

On the server, as the user the agents should run as (not root), run:

```sh
curl -fsSL https://raw.githubusercontent.com/Vibiz-ai/principia/main/scripts/install.sh | bash -s -- --relay <relay URL>
```

The script:

- installs Node and the build tools;
- downloads and builds Principia;
- starts it as a background service that comes back after a reboot;
- installs the Claude Code CLI;
- prints a **pairing code**: a QR code plus a link.

Running the script again updates Principia.

## 3. An app, then pair

| App | How to get it |
|---|---|
| **Browser** (any phone or computer) | Open the relay URL. On a phone, use Share → Add to Home Screen to get an app icon. |
| **iPhone app** | Built from `packages/app` with Xcode for now. It is not on the App Store or TestFlight yet. |
| **Mac app** | Built from `packages/desktop` (`pnpm --filter @principia/desktop dist`). It is not notarized yet, so other Macs warn. |

Open the app, tap **Pair**, then scan the QR code from step 2 or paste the link. A code works once, for 5 minutes.
To get a new one, run this on the server:

```sh
principia device pair start --name "My laptop"
```

## 4. Sign in on the server

Agents use the server's own logins. In the app, open **Connections → Logins** and sign in to Claude, plus GitHub if
agents will push code. You can also sign in on the server itself with `claude` and `gh auth login`.

Then open **New agent → + New project**, type a GitHub repo (`owner/repo`), and start your first agent.

## Everyday use

- **Updating:** run the install command again.
- **Settings:** edit `~/.config/principia/principiad.env`, then run `systemctl --user restart principiad`.
- **Is it running?** Run `principia status`, or `journalctl --user -u principiad -n 50` to see the logs.
- **A lost phone:** open Connections → Devices and revoke it, or run `principia device revoke`.
- **Notifications** reach iPhones once the relay has an Apple push key (`packages/relay/deploy/set-apns.sh`).
