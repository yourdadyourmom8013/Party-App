/* Old address kept on purpose (0.3.2 and older pages may still ask for /app.js or /app-0.3.2.js).
   This does nothing but hand over to boot.js, which sees the page is out of date and refreshes it. */
(function () { var s = document.createElement('script'); s.src = '/boot.js'; document.head.appendChild(s); })();
