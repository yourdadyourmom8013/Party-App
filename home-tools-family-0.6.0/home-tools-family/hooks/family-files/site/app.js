/* Old address kept on purpose. A phone that saved an older Family page may still ask for /app.js.
   This does nothing but hand over to boot.js, which sees the page is out of date and refreshes it. */
(function () { var s = document.createElement('script'); s.src = '/boot.js'; document.head.appendChild(s); })();
