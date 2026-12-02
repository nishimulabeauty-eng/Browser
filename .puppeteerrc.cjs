// Puppeteer reads this file both when it downloads the browser (during
// `npm install` / `yarn install`) and when it launches it.
//
// The browser is kept inside the project folder instead of the home folder,
// because hosts like Render only carry the project folder over from the
// build step to the running service.
const { join } = require("path");

module.exports = {
  cacheDirectory: join(__dirname, ".cache", "puppeteer"),
  // Turtle Browser only uses the small "headless shell" build of Chrome,
  // so skip the much larger full Chrome download.
  chrome: { skipDownload: true },
  "chrome-headless-shell": { skipDownload: false },
};
