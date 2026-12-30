# Stanza attendance portal

Start it with `npm start` (or double-click `start.command` on a Mac), then open http://localhost:4600 in Chrome or Safari.
Needs Node.js 22.13 or newer and a webcam. Run `npm install` once if `node_modules` is missing.
It can also run [on the internet](#on-the-internet), at Vercel.

| Screen | Address | Use |
| --- | --- | --- |
| Attendance portal | `/` | Marks attendance once a day. Later scans only show the time of the first. |
| First-time registration | `/register` | Name, Room No and one look at the camera, once per student |
| Admin | `/admin` | Add students by photo or live scan, registers, Excel download, tablet, security log, emails to parents, settings |

The [tablet at the reception](#reception-tablet) is an app of its own. It is connected under Tablet in the admin.

## Real face check

Students only look at the camera. While they do, the page watches three things:

| Reading | How | Refuses |
| --- | --- | --- |
| Skin | Two MiniFASNet models compare the face with paper and screens | Prints, phones, monitors |
| Device | A detector looks for a phone, tablet, laptop, book or paper around the face | Phones and prints with their edges in view |
| Movement | A blink, or a head that turns in 3D. A photo moves as one flat sheet | Photos that look like skin |

Most people move enough within one or two seconds. From somebody who sits quite still, a slow or half blink is enough, and the portal waits up to 25 seconds for it.

All three have to agree before a scan counts, and the server applies the same rules again. If the face changes during a scan, the check starts again, so a real face cannot open the way for a photo. After two refusals the check becomes strict, after four the portal pauses for 20 seconds. Refused faces are listed under Security in the admin with their readings, never with a picture. **Test the check** there shows the readings live without marking anything.

### Tested on recordings

Recorded clips and pictures were played to the running portal as if they came from the camera:

| Held up to the camera | Tried | Got through |
| --- | --- | --- |
| Video playing on a phone or monitor | 10 | 0 |
| Photo on paper or on a screen, waved about | 130 | 0 |
| Cut-out face moved by hand | 14 | 0 |
| Printed face worn like a mask on a real head | 24 | 15 |

For the cut-outs and 58 of the waved photos, the present rules were run on readings recorded earlier.

20 of 23 real people were accepted, most within 4 seconds. Two never moved or blinked in their clip, so the portal could not confirm them. One was refused as a photo.

The limits were set on the same recordings, so expect other cameras to do a little worse. Try your own: Admin, Security, **Test the check**. What can still get through:

- a printed face worn like a mask, because a real head moves behind it. The strict setting does not stop it either, so keep the camera where staff can see it
- a good video on a monitor that fills the whole camera view

## Face recognition

Every face becomes 512 numbers, made in the browser by a ResNet-101 trained on 17 million pictures. The graphics chip needs about 30 ms for that. Browsers that cannot use it need half a second, so the portal gets slower there but works the same.

A student is saved as the average of 5 looks, or of the uploaded photos, and a scan is the average of at least 3 looks.

| Tested on | Result |
| --- | --- |
| 99 Indian actors, 5 pictures saved of each, 4,752 scans made of 3 other pictures | All recognised, nobody taken for someone else |
| The same scans compared with every other actor, 465,696 pairs | 1 pair close enough to be mixed up |
| 1,477 pairs of different Indian men and women in their twenties (FairFace photos) | None close |
| Four people on a webcam, again on another recording | All recognised, except with a surgical mask on |

Students have to take off a surgical mask. Identical twins were not tested.

A new student whose face looks like a registered one is sent to the admin, who can add them and is told who they resemble.

## Reception tablet

`tablet/stanza-tablet.apk` is an app for Android 8 or newer. It scans by itself, shows the student's name and says it. There is nothing to tap and nobody can register there. Put it on the tablet in the admin under **Tablet**, which shows every step. There are two ways:

| | Set up by cable | Installed by hand |
| --- | --- | --- |
| Leave or close the app, open another one | Needs the tablet password | Anyone can, with a little effort |
| Remove the app, reset the tablet in its settings | Needs the tablet password | Anyone can |
| After a restart | The app opens by itself | Choose it as the home app when Android asks |
| Needs | A new or reset tablet without accounts | Nothing |

Staff hold a finger on the tablet's screen for three seconds and type the tablet password. Then they can change the volume or Wi-Fi, connect to another computer, close the app or remove it. After five wrong passwords the next try has to wait, longer each time.

If the app crashes, or something else comes to the front, it is back and locked within seconds. The Wi-Fi settings close by themselves after three minutes. A closed app stays closed until somebody opens it or restarts the tablet, and Admin shows the tablet as not locked. When the app is removed with the password, the tablet disappears from Admin.

- The tablet checks and recognises faces itself, with the same models and rules as the portal. For that it keeps the names and face numbers of the students, but no photos.
- Attendance is marked once a day per student, whether at the tablet or at the portal. The day and time are those of this computer.
- It connects to the app on the internet in the same way: hold it in front of the code that Admin shows there. A tablet that was set up by cable stays locked when it changes over (tablet password, Connect to another computer).
- While this computer is off or out of reach, the tablet goes on by itself and sends its marks later. New students and changes reach it within 15 seconds, when both are on the same network.
- Everything they send each other is encrypted with a key from the pairing code. This computer listens on port 4601 only while a tablet is connected.

What no app can prevent: holding the power button for about ten seconds restarts a tablet (the app comes back by itself), an empty battery switches it off, and most tablets can be reset with their buttons while they start. Keep it plugged in and in sight.

The folder `tablet` also has the source of the app. `gradle assembleRelease` builds it with JDK 21 and the Android SDK 36. An update only installs over the old app if it is signed with the same key, so keep a private copy of `tablet/stanza.keystore` and `tablet/signing.properties`.

## Emails to parents

Add a parent's email to each student (Students, Edit), then switch the emails on in the admin under **Settings, Emails to parents**. Just after midnight the parents of every student without attendance for that day get an email with the student's name, room and the date.

- It needs an email account to send from. Gmail wants an app password for this, which exists only with 2-Step Verification: myaccount.google.com/apppasswords. A personal Gmail account may send about 500 emails a day.
- This computer has to be on, awake and online after midnight. If it is not, the emails go out as soon as it is, for up to seven days back.
- Nobody gets an email for a weekly day off, for the day a student was added, or for days before the emails were switched on. Each student and day brings one email at most.
- The emails wait, and the sending address is told so, while a tablet that is out of contact may still have marks for that day, or when nobody out of five or more students was marked, as on a holiday. Settings then asks whether to send them.
- The app password is saved in `data/attendance.db` as plain text, so that the app can use it. On the internet it is encrypted. It can be revoked in the Google account at any time.

Daily shows for each absent student whether the email was sent. A correction made there later does not take an email back.

## On the internet

The same app runs at Vercel, with a database at Turso, which is SQLite as well. Pages and models are plain files there, and `api/index.js` answers everything under `/api`. Its database starts empty and has nothing to do with the one on a computer.

| | On a computer | On the internet |
| --- | --- | --- |
| Portal and registration | Open to anyone at that computer | Only on devices where the admin PIN was typed once. Settings lists them and removes them |
| Admin PIN | 4 to 12 digits | 8 to 12 digits |
| Data | `data/attendance.db` | A database at Turso |
| Tablet | On the same network | Anywhere with internet, over HTTPS. Changes reach it within a minute |
| Emails to parents | Just after midnight | Within ten minutes after midnight while a tablet is connected, otherwise between 12:30 and 1:30 am |

After five wrong PINs the address they come from has to wait, longer each time.

To set it up:

1. Create a project at Vercel and connect a Turso database to it under Storage. That sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
2. Add three environment variables, each a long random text: `SETUP_CODE` (whoever has it chooses the admin PIN), `CRON_SECRET` (for the daily call that sends the emails) and `SECRET_KEY` (encrypts the password of the sending address). Outside India also set `TIME_ZONE`, for example `Europe/London`.
3. Run `npx vercel deploy --prod` in this folder. If Vercel refuses because the commit author has no access, connect your GitHub account to Vercel first, under Account Settings, Authentication.
4. Open `https://<your project>.vercel.app/admin#setup=<SETUP_CODE>` and choose the PIN.

`vercel.json` has the rest: servers in Mumbai, the daily call and where `/stanza-tablet.apk` leads. Vercel's free plan is for non-commercial use.

## Database

Everything is in `data/attendance.db` (SQLite): `employees` (students: name, room, parent's email), `photos`, `faces`, `attendance`, `absences` (emails sent), `scans`, `blocked`, `tablets`, `visitors` (who is signed in), `tries` (wrong PINs), `settings`.
To back up, stop the app and copy the `data` folder. It holds photos and biometric data, so keep copies private.
Databases from earlier versions are upgraded on start: the USN becomes the room number. Students, faces and attendance stay as they are.
Faces saved before 30 December 2026 come from an older recogniser. Those students scan as usual, and their first clear scan also saves the new numbers. Nobody has to register again.

## Limits

- On a computer the portal and the admin answer only on `localhost`. To use them on a phone, run the app on the internet, because phone browsers allow the camera only on `localhost` or over HTTPS.
- A new day starts at midnight on this computer's clock. On the internet it is midnight in India, or in the `TIME_ZONE` you set.

Models and their licences: `models/README.txt` and `tablet/models/README.txt`. Tests: `npm test`
