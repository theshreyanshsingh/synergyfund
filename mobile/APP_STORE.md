# SynergiFund on the App Store (iPhone and iPad)

## What is set up

- Apple Developer team **Candid Promotions LLC** (Team ID `8PJ65D3FXP`), set as `ios.appleTeamId` in `app.json`.
- Bundle ID `com.synergifund.app`, registered under Certificates, IDs & Profiles; the app record in App Store
  Connect uses it.
- Version `expo.version` (shown in the store) and build number `ios.buildNumber` in `app.json`. **Every upload needs
  a higher build number** (or a new version): raise `ios.buildNumber` before building again.
- Signing is automatic: Xcode signs with Apple's cloud-managed distribution certificate through the Apple ID added in
  Xcode › Settings › Accounts. Nothing to keep in `~/secrets` for iPhone.
- Speech recognition, camera, microphone, photo library and location (while in use: site photos note where they were
  taken) messages are in `ios.infoPlist`. The speech one is needed
  because the Agent's voice input uses Apple's Speech framework inside the web view; without it iOS closes the app.

## Building and uploading on this Mac

Needs Xcode (26.4 or newer for Expo SDK 58) selected with `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.

From the `mobile` folder:
```bash
npx expo prebuild --platform ios
```
```bash
cd ios && xcodebuild -workspace SynergiFund.xcworkspace -scheme SynergiFund -configuration Release -destination 'generic/platform=iOS' -archivePath build/SynergiFund.xcarchive DEVELOPMENT_TEAM=8PJ65D3FXP CODE_SIGNING_ALLOWED=NO archive
```
```bash
codesign --force --deep --sign - --timestamp=none --entitlements SynergiFund/SynergiFund.entitlements build/SynergiFund.xcarchive/Products/Applications/SynergiFund.app
```
```bash
xcodebuild -exportArchive -archivePath build/SynergiFund.xcarchive -exportPath build/upload -exportOptionsPlist ../store/ios/ExportOptions.plist -allowProvisioningUpdates
```
The archive is made unsigned: a signed archive first needs a development profile, which Apple only issues once an
iPhone is registered to the team, and Xcode 27 refuses an ad hoc ("-") signature in the build. An unsigned app carries
no entitlements, so the export would drop `aps-environment` and the app would get no push notifications or call rings;
the `codesign` step puts the app's entitlements back on it before the export. Check the exported app has them
(unzip the .ipa, then `codesign -d --entitlements :- Payload/SynergiFund.app` shows `aps-environment => production`).
The export step signs it for the App Store and uploads it to App
Store Connect (`store/ios/ExportOptions.plist`). Apple then processes the build for 5–30 minutes before it shows in
TestFlight and can be picked for review. Run it with `EXPO_PUBLIC_APP_URL` unset so the app opens the live site.

## Store listing (App Store Connect › the app › App Store)

- **Name**: SynergiFund
- **Subtitle** (26 of 30): Real estate team workspace
- **Promotional text**: Photograph a receipt and split it across properties, track rehab draws and payments, and talk
  to your team, all in one place.
- **Description**:

  SynergiFund is the private workspace for real estate investment teams. Everything about each house, from the
  purchase to the last draw, is in one place your partners, staff and contractors can open from their phone.

  • Properties: purchase price, ARV, rehab budget, loans and next steps for every house.
  • Receipts: contractors photograph a receipt and the store, items and tax are read for them. They check it, pick
    the property (or split it between several) and submit it for approval.
  • Expense tracking: what is being spent on each property, by category and by contractor, with exports to Excel,
    CSV and QuickBooks.
  • Rehab draws: budgets by line item, what was drawn, what is pending and what is left to withdraw.
  • Payments: mortgage payments, insurance, taxes and other bills, with what is due this week.
  • Documents: contracts, closing statements and photos filed by property and company.
  • Team chat and calls: a room for every property, channels, direct messages, and voice and video calls.
  • Tasks and calendar: who does what, and when.
  • The SynergiFund Agent: ask about your portfolio in plain words, attach a photo or a document, work out an ARV
    from sold comps, or draft an email.

  Accounts are created by your workspace administrator.

- **Keywords** (92 of 100): real estate,investor,rehab,draws,receipts,expenses,property,flip,contractor,construction,CRM
- **Support URL**: https://admin.synergifund.com/support (contact details, accounts, deleting an account).
  **Marketing URL**: https://admin.synergifund.com
- **Privacy Policy URL**: https://admin.synergifund.com/privacy
- **Category**: Business (secondary: Productivity). **Price**: Free.
- **Copyright**: 2026 Candid Promotions LLC
- **Screenshots**: 6.9-inch iPhone (1320 × 2868) and, because the app runs on iPad, 13-inch iPad (2064 × 2752).

## App Review information

- **Sign-in required**: a reviewer account that cannot see real business data: a Contractor assigned only to a demo
  property with sample data. Do not provide elevated access to the live portfolio to demonstrate staff features.
  Verify the submitted build with the exact account listed in App Store Connect and describe any role limits.
- **First review (October 2026)**: Apple asked for more information (Guideline 2.1, usual for a new developer
  account): a screen recording on a real iPhone starting from launching the app, the app's purpose and audience,
  review instructions with the demo login, the outside services it uses, regional differences and any regulation.
  The answers (Notes, the reply, App Privacy) are in [APP_REVIEW.md](APP_REVIEW.md); how to set up the reviewer
  account and what to record are in `~/Desktop/SynergiFund App Store/App Review reply.txt`.
- **Outside AI (Guideline 5.1.2)**: before anything of theirs goes to an AI model (the Agent, Talk, receipt reading,
  call notes), each person sees a notice and taps Agree and continue, once per account (`aiConsentAt`).
- **Chat safety (Guideline 1.2)**: anyone can report a message (the admins are notified at once with a link to it)
  and block a person (their messages are hidden; no direct messages either way). Admins can delete any message and
  remove people.
- **Distribution**: requested as Unlisted App Distribution (on the App Store, reachable only by link), because the
  app is for teams whose administrators create the accounts (Guideline 3.2).

## App Privacy (App Store Connect › App Privacy)

No tracking, no ads, no analytics SDKs. Data is linked to the person's account and used for **App Functionality**
only (the full list is in [APP_REVIEW.md](APP_REVIEW.md)):
- Contact Info: Name, Email Address. Identifiers: User ID. Usage Data: Product Interaction (activity log).
- Location: Precise Location (where site photos are taken, from 1.0.5).
- User Content: Emails or Text Messages (chat), Photos or Videos, Audio Data (Talk and call notes), Other User
  Content (documents, receipts, tasks).
- Financial Info: Other Financial Info (expenses, loans, costs).

## Calls and notifications on iPhone

- **Calls** ring on the iPhone's own call screen (CallKit), also over the lock screen and with the app closed, through
  Apple's call push (PushKit). The system sees the actual call type: voice or video. Media connects inside
  SynergiFund. If Answer leaves you on the system call screen, unlock the phone and open SynergiFund promptly to
  join the pending call. Decline works without opening the app. While it rings the phone asks the
  server every 2 seconds whether it still should, and rings as long as the server says (not by its own clock).
- **Answering a call while on another one** (on any device: the call screen, a notification, the ringing card) ends
  the call the person was in; that device says so.
- **Messages, mentions and missed calls** arrive as notifications; a tap opens that page. The app asks for permission
  once, after sign-in.
- **Leaving the app or locking the phone during a call still ends it**: the call runs in the app's page, and iOS stops
  a page's microphone in the background.
- **Setup**:
  - an Apple push key (Certificates, IDs & Profiles › Keys, with Apple Push Notifications service, Environment
    **Production** and **Team Scoped (All Topics)**: TestFlight and App Store builds use Production, and the call
    pushes use their own topic) on the server as `APNS_KEY_FILE` (or `APNS_KEY`) and `APNS_KEY_ID`;
  - Push Notifications turned on for the App ID `com.synergifund.app`;
  - `ios.entitlements` and `UIBackgroundModes: voip` are in `app.json`.
- **If a locked iPhone doesn't ring**: open Settings › App › Call connection (on a computer, signed in as that person).
  1. "Apple push key" must say set; missing or unreadable means the server's `APNS_KEY_ID` / `APNS_KEY_FILE` (Setup above).
  2. "This account's iPhone" must say registered; if not, open the iPhone app while signed in, then check again.
  3. Lock the iPhone and tap Test call notification: if it doesn't ring, the line under it says what Apple answered.
- **App Store Connect**: China mainland is left out of availability (Apple does not allow CallKit apps there).
- **Check after export**: `codesign -d --entitlements :- Payload/SynergiFund.app` must show `aps-environment`.
