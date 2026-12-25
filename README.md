# Video-Growth · YouTube A/B Tests

Track real finish signals for title and thumbnail tests, review outcomes, and keep retests separate.

**Status:** Configured web app plus read-only Chrome extension. A database is required before saving team state. Initials-only sign-in requires no session secret.

![Three-step workflow overview](docs/images/workflow.svg)

## Start here

Choose **Code → Download ZIP**, extract it, then open a Terminal in the extracted project folder. Git users can clone the repository instead.

Node.js 24 and npm for this guide, a PostgreSQL database, and Chrome for the extension.

```sh
npm ci
cp .env.example .env.local
```

Configure database storage below, then start the app with `npm run dev`.

Open **http://127.0.0.1:8770**. Keep the server window open while using the app.

Set `DATABASE_URL` in `.env.local` to enable saved team state. `SESSION_SECRET` is optional for initials-only access. Open Settings and confirm storage readiness, then configure approved Sheets and YouTube access. Install and connect the extension only after the app is ready.

[Step-by-step setup and troubleshooting](docs/GETTING_STARTED.md).

## What needs configuration

| Item | What to know |
| --- | --- |
| DATABASE_URL | Required PostgreSQL connection string. |
| SESSION_SECRET | Optional private random value for signed cookies. Without this and a shared password, initials-only cookies are unsigned. |
| Sheets, YouTube and extension | Configure approved read access and connect the browser after storage is ready. |

## Downloads and help

- [Download and build guide](docs/DOWNLOADS.md) — source files versus packaged apps.
- [Developer reference](docs/REFERENCE.md) — workflow details and relevant limits.
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Usage and licensing](USAGE.md).

## After the decision

YouTube keeps option A when it declares no winner, so a B or C decision still needs a manual change in Studio. Review says so before you save and copies the chosen title. History then compares each decided title with the public title from the latest scan and lists the ones that are not live. Thumbnails are shown side by side for a check by eye.

Opening a finished test report in Studio also sends its watch-time shares to Review, matched to A/B/C by title. Shares already in the sheet always win. Reports that do not add up to 100% are ignored.

The number beside History counts chosen titles that are not live. With browser notifications on, each one is also announced once.

In Review, **Copy result for the sheet** copies the Studio finish date and the shares in the order of the sheet's columns and opens the first empty cell. Cells that already hold a value, and the Done column, are left alone. Row numbers come from the latest scan, so check the title before pasting.

**Worth testing?** on Insights takes a video link and shows how often your 30 past tests on videos with the most similar daily views gave an answer. Detector marks running tests with a low chance. Daily views are the video's lifetime average, so treat it as a guide.

**Ideas for title B** appears under that check: the five past title tests closest in topic with their watch-time shares, the title patterns that are proven in your tests, and a button that copies a prompt for five new titles. The app itself calls no AI service.

**Daily views** are saved by every scan for videos whose test started in the last 90 days (`video_daily_views`). No screen shows them yet; they are collected so a title change can later be compared with the days before it.

Once a day the extension opens the Studio page of up to eight tests that are two to three weeks old and have no Studio signal, in a background tab, on channels you already have open. `DISABLE_TARGETED_CHECKS=1` turns this off.

**Insights** shows, per channel, how many tests ended without an answer and how often B beats A, plus which title patterns do better inside the same test. Every rate has its sample size and likely range. With fewer than ten tests no conclusion is shown.

## Review outcomes

The focused Review panel offers A/B/C, Not enough viewers / views, Not enough impressions, Not enough data, Performed similarly, No clear winner, Kept current, and Retest later. C appears when C evidence exists. Specific no-winner reasons retain the existing `NO_CLEAR` decision category and are saved in the action note, shown in History, and available when correcting a decision. Old combined no-clear decisions keep their original label. Include reviewer notes in an export to include the specific reason. No existing records or database schema are rewritten.
