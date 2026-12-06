# Osmo OS

> **מצב מאובטח:** שום דבר לא נשמר במכשיר. קבצים, הגדרות, היסטוריה, מועדפים ואפליקציות מותקנות נמחקים כשסוגרים או מרעננים את החלון. דפדפן הענן משתמש בפרופיל Chrome זמני, ונמחק 30 שניות אחרי שחלון Osmo OS נסגר. גם אפליקציית Windows מוחקת את כל הנתונים ביציאה. היוצא מן הכלל היחיד, שאפשר לכבות בהגדרות: הכתובת והמפתח של דפדפן הענן.

מערכת הפעלה של **Osmo Softwares** שעובדת כולה תחת GitHub:

| חלק | איפה רץ | מה זה |
|---|---|---|
| **Osmo OS (ממשק)** | GitHub Pages | שולחן עבודה בדפדפן: חלונות, טרמינל, קבצים, דפדפן, משחקים. מצב טלפון בסגנון אנדרואיד |
| **מחשב מרוחק** | GitHub Codespaces | מחשב לינוקס אמיתי בענן עם Google Chrome, נפתח בכל דפדפן |

## דפדפן ענן: גלישה אמיתית בתוך Osmo OS שבדפדפן

Chrome אמיתי רץ ב-GitHub Codespaces (`cloud-browser/server.js`) ומוזרם ישירות לחלון הדפדפן של Osmo OS. הכרטיסיות, שורת הכתובת, המועדפים וההיסטוריה הם של Osmo, וכל אתר עובד בתוך החלון.
1. מדליקים את ה-Codespace ב-https://github.com/codespaces. השרת עולה לבד על פורט 8787.
2. בדף הבית של הדפדפן ב-Osmo OS מדביקים את כתובת ה-Codespace (`…github.dev`) ולוחצים **חבר**.
3. החיבור הראשון מקשר את השרת למפתח של ה-Osmo OS שלך, ומשם רק הוא יכול להשתמש בו. לקישור מחדש מריצים `rm ~/.osmo-cloud-key` בטרמינל של ה-Codespace.
קבצים שמורידים מאתרים מגיעים למחשב שלך. אין שמע (הווידאו מתנגן בלי קול).

## Osmo OS ל-Windows: גלישה בכל אתר בתוך המערכת

**[הורד את Osmo-OS-Setup.exe](https://github.com/osmomusic/osmo-os/releases/latest/download/Osmo-OS-Setup.exe)**

גרסת Windows מריצה את Osmo OS עם מנוע Chromium אמיתי. הדפדפן שבתוך המערכת פותח כל אתר, כולל Beatport, יוטיוב ו-Gmail, עם כרטיסיות, היסטוריה, מועדפים והורדות לתיקיית ההורדות של Windows. F11 עובר למסך מלא.
את קובץ ההתקנה בונה GitHub Actions אוטומטית בכל עדכון (`.github/workflows/build-windows.yml`), והוא מתפרסם ב-Releases.
ההתקנה לא חתומה דיגיטלית, ולכן Windows עשוי להציג "Windows protected your PC". לוחצים **More info** ואז **Run anyway**.

## 1. הפעלת הממשק (GitHub Pages)

1. ב-GitHub: **Settings → Pages**
2. ב-Source לבחור **Deploy from a branch**, ענף `main`, תיקייה `/ (root)`, ואז **Save**
3. אחרי דקה-שתיים הממשק זמין בכתובת `https://osmomusic.github.io/osmo-os/`

## 2. המחשב המרוחק (GitHub Codespaces)

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/osmomusic/osmo-os?quickstart=1)

1. לוחצים על הכפתור (או באפליקציה **מחשב מרוחק** בתוך Osmo OS)
2. בפעם הראשונה ההתקנה לוקחת כמה דקות (Chrome וגופנים בעברית)
3. בלשונית **Ports** פותחים את **Osmo OS Desktop** (פורט 6080). הסיסמה היא `osmo`
4. Chrome נפתח לבד. קליק ימני על שולחן העבודה פותח את התפריט (Chrome, טרמינל)

### כמה זה עולה
חשבון GitHub חינמי כולל בכל חודש 120 שעות ליבה (כ-60 שעות על מכונה של 2 ליבות) ו-15GB אחסון.
המחשב נכבה לבד אחרי זמן ללא שימוש, והקבצים בתיקיית הבית נשמרים עד שמוחקים את ה-Codespace.
את המחשבים הפעילים מנהלים ב-https://github.com/codespaces

## התקנת תוכנות

- **בממשק (Osmo Store):** חנות אפליקציות עם משחקים, כלים, מוזיקה ואתרים. אפשר להתקין ולהסיר, וגם להוסיף כל אתר כאפליקציה. בטרמינל: `apt list`, `apt install g2048`, `apt remove g2048`.
- **קבצים:** העלאה מהמחשב (עד 1.5MB לקובץ) והורדה חזרה למחשב.
- **במחשב המרוחק:** כל תוכנת לינוקס, עם `osmo-install vlc gimp audacity`. התוכנה נוספת לתפריט הקליק הימני.

## קבצים

- `index.html`: ממשק Osmo OS
- `cloud-browser/server.js`: שרת דפדפן הענן (Node 22, בלי תלויות)
- `.devcontainer/cloud.sh`: מפעיל את שרת דפדפן הענן ב-Codespace
- `desktop/`: אפליקציית Windows (Electron): `main.js`, `preload.js`, `package.json`
- `.devcontainer/devcontainer.json`: הגדרת המחשב המרוחק (Ubuntu עם שולחן עבודה בדפדפן דרך noVNC)
- `.devcontainer/setup.sh`: התקנת Google Chrome וגופנים בעברית (רץ פעם אחת)
- `.devcontainer/start.sh`: פתיחת Chrome אוטומטית בכל הפעלה

---
פותח על ידי **Osmo Softwares** · 050-5788881
