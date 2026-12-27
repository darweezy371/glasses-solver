# Glasses Solver

A 600x600 HUD web app for Meta Ray-Ban Display: aim, tap, read the answer.

## Run locally
    npm install
    cp .env.example .env.local   # add your key
    npm run dev                  # http://localhost:3000

## Deploy to Vercel
1. Push this folder to a GitHub repo.
2. In Vercel: Add New > Project, import the repo.
3. Add the environment variable `ANTHROPIC_API_KEY` (and ideally `ACCESS_CODE`).
4. Deploy.

## Use on the glasses
Camera access in Meta web apps has conditions (as of December 2026):
- Glasses software v131 or later
- A verified developer account in the Meta Wearables Developer Center
- Developer Mode, testing on your own glasses
- Permission granted when asked

An app added by URL without verification cannot use the camera, and production
releases have separate eligibility rules. Check Meta's current documentation:
https://wearables.developer.meta.com/docs/develop/webapps/build/camera-and-mic/

Add the app by its URL (include `/?code=YOUR_CODE` if you set an access code).

## Controls
- Tap / Enter / Space: take photo, or go to the next question
- Up / Down: scroll a long answer
