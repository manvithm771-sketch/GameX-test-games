# GameX Test Games

Upload one HTML5 game ZIP at a time into `incoming/` and commit it to `main`. GitHub Actions validates the ZIP, builds a dedicated Android WebView APK, runs an emulator launch smoke test, uploads the APK and report as workflow artifacts, then removes the processed ZIP from the repository.

## ZIP format
The archive must contain `index.html` at its root or inside one top-level folder, plus local CSS, JS, images, audio and other assets. Upload only one ZIP at a time. Use a unique filename such as `000001-Block-Burst.zip`.

## Test limits
The pipeline checks archive safety, entry-point presence, APK compilation, emulator installation and app launch. It cannot prove every gameplay mechanic, device compatibility or long-session performance. Those require manual testing. APK and report artifacts are retained for 14 days and are not committed to Git history.
