/* Help text for the small info buttons (Family 0.13.0).
   Self-contained: plain data, no app code. Reusable in other apps such as Boy Band.
   Each entry: title (used in "About <title>"), what, how (1-3 short steps), know (optional). */
(function () {
  'use strict';
  window.FamHelpText = {
    today: {
      title: 'Today',
      what: 'Today is the family overview. It shows to-dos that are due, events coming up this week, the grocery list, and the latest chat messages.',
      how: ['Open the Today tab at the bottom.', 'Tap Calendar, Open, or a card to jump to that part of Family.'],
      know: 'You only see items you are allowed to see. A Just-me note or a private event does not show up for anyone else.'
    },
    'private-chat': {
      title: 'Private chat',
      what: 'A private chat is a conversation with only the people you pick. The Family chat is for everyone.',
      how: ['In Chat, tap + Private chat.', 'Pick the people who should be in it.', 'Send messages the same way as in Family chat.'],
      know: 'People who are not in that chat cannot see it, and it is not listed for them.'
    },
    disappearing: {
      title: 'Disappearing messages',
      what: 'Disappearing messages delete themselves after a set time, so old chat does not stay forever.',
      how: ['In Chat, tap the Disappearing messages line.', 'Choose Off, 1 day, 1 week, or 1 month.'],
      know: 'This setting is for the chat you are looking at. It does not delete notes or calendar items.'
    },
    gif: {
      title: 'GIFs',
      what: 'The GIF button sends a short moving picture in chat.',
      how: ['In Chat, tap GIF.', 'Pick one from the family GIFs, or add a new one.', 'It sends to the chat you have open.']
    },
    camera: {
      title: 'Pictures',
      what: 'The camera button adds a photo to the chat. You can also paste a photo into the message box.',
      how: ['Tap the camera button and choose a photo, or copy a photo and paste it into the message box.', 'Check the preview.', 'Tap Send.'],
      know: 'Photos are shrunk on the phone before they are saved, which also removes location details stored in the picture.'
    },
    todos: {
      title: 'Calendar to-dos',
      what: 'A to-do is a task on the calendar, such as taking out the trash. It can have a due day and a reminder.',
      how: ['Open Calendar and tap + To-do.', 'Type what needs doing and pick the day.', 'Tap Save. Tick the box when it is done.']
    },
    repeat: {
      title: 'Repeat',
      what: 'Repeat makes an event or to-do happen again, such as every week or every month.',
      how: ['When adding or editing an event or to-do, open Repeat.', 'Choose how often it repeats.', 'Save. Later you can change or delete just one date, or this date and the ones after it.'],
      know: 'Repeat works when one day, or one range of days, is picked.'
    },
    alerts: {
      title: 'Reminder choices',
      what: 'An alert is a phone notification before an event starts. Choices include at the time, 15 minutes before, 1 hour before, 1 day before, 1 week before, and 1 month before.',
      how: ['Open the event.', 'Under Alert, pick when you want to be reminded.', 'Use + Add another reminder if you want up to 3 alerts.'],
      know: 'All-day events alert at 8:00 AM. Only people who can see the event get the alert. Phone notifications must be on in Me.'
    },
    checklist: {
      title: 'Notes checklist',
      what: 'A checklist is a list of lines you can tick off inside a note, such as a packing list.',
      how: ['Open a note and tap + Add checklist item.', 'Type the line. Tap + again for the next line.', 'Tick a line when it is done.']
    },
    visibility: {
      title: 'Who can see this?',
      what: 'This chooses who can open the note, event, or to-do. Everyone shares it with the family. Just me keeps it for you. Only people I pick shares it with the people you choose.',
      how: ['Open the note, event, or to-do.', 'Under Who can see this?, pick Everyone, Just me, or Only people I pick.', 'Save.'],
      know: 'A Just-me note is saved on the Umbrel, but only you can see it. Other family members cannot open it.'
    },
    gift: {
      title: 'Gift ideas',
      what: 'Gift ideas starts a private note for short clues about presents, all year.',
      how: ['In Notes, tap New gift ideas note.', 'Add who, what they mentioned, and the date.', 'Tap Save.'],
      know: 'It starts as Just me. It is saved on the Umbrel, but only you can see it.'
    },
    house: {
      title: 'House info',
      what: 'House info is a shared note with headings for appliances, filters, paint colors, HVAC and the water heater, the breaker map, and the 2015 Honda Pilot.',
      how: ['In Notes, tap House info.', 'Fill in the headings. You can add photos of stickers, filter sizes, or paint lids.', 'Tap Save.'],
      know: 'If a House info note already exists, this button opens that note instead of making another one. Everyone in the family can see it.'
    },
    pin: {
      title: 'Pin to top',
      what: 'Pin to top keeps a note at the top of the Notes list so it is easy to find.',
      how: ['Open the note for editing.', 'Turn on Pin to top.', 'Tap Save.']
    },
    folders: {
      title: 'Folders',
      what: 'Folders group notes, such as recipes or school.',
      how: ['In Notes, tap + Folder and give it a name.', 'When you save a note, pick that folder.', 'Tap a folder at the top of Notes to see only those notes.'],
      know: 'Deleting a folder does not delete its notes. They move back to Notes.'
    },
    staples: {
      title: 'Staples',
      what: 'Staples is the family list of household must-haves, such as toilet paper and coffee. Everyone sees the same staples.',
      how: ['Open Groceries and scroll to Staples.', 'Add a staple in the box at the bottom of that section, or tap x to remove one you do not keep.']
    },
    backup: {
      title: 'Opened the backup',
      what: 'Opened the backup puts that staple on the grocery list, for when you start the spare one.',
      how: ['In Staples, tap Opened the backup next to the item.', 'It appears on the grocery list above.'],
      know: 'If it is already on the grocery list, tapping again does not add a second one.'
    },
    look: {
      title: 'Look',
      what: 'Look changes the colors of Family on this phone. Choices include Automatic, Classic, Dark, and the holiday looks.',
      how: ['Tap Me.', 'Under Look, tap a swatch.', 'The choice stays on this phone. Other phones keep their own look.'],
      know: 'Automatic uses Classic most of the year and switches to a holiday look around that holiday, using the date on this phone.'
    },
    notifications: {
      title: 'Phone notifications',
      what: 'Notifications tell this phone about new messages, reactions, calendar alerts, to-dos, and groceries, even when Family is closed.',
      how: ['Tap Me and find Phone notifications.', 'Turn them on for this phone if they are off.', 'Choose which kinds you want.'],
      know: 'Each phone has its own notification choices. On iPhone, Family usually needs to be on the Home Screen before notifications can be allowed.'
    },
    paste: {
      title: 'Pasting photos into a note',
      what: 'You can paste one or more photos into the Write part of a note. They are added like photos added with + Add photo.',
      how: ['Copy a photo.', 'In the note, tap in Write, press and hold, and tap Paste.', 'Tap Save to keep them with the note.'],
      know: 'Pasting ordinary text still works as usual. Photos follow who can see the note.'
    },
    seen: {
      title: 'Read receipts (Seen by)',
      what: 'Shows who has seen an item across Chat, Calendar events, To-dos, Notes, and Groceries.',
      how: ['Look for "Seen by" with small initials under a message, note, calendar item, or grocery item.', 'Tap "Seen by" to see exact times and who has not seen it yet.'],
      know: 'Private items only ever list people who are allowed to see them. You can turn off sending your own receipts under Me.'
    },
    editgroc: {
      title: 'Editing a grocery item',
      what: 'You can fix or change the name of something on the grocery list, for example change "milk" to "oat milk".',
      how: ['Open Groceries and tap Edit next to the item (or press and hold the item and tap Edit).', 'Change the name, then tap Save. Tap Cancel to leave it as it was.'],
      know: 'Everyone in the family sees the change. Ticking the box still checks the item off, and reactions and "Seen by" stay with the item.'
    },
    storeprices: {
      title: 'Store prices on groceries',
      what: 'You can write down what an item costs at different stores, like Walmart $1.00 and Food Lion $2.00.',
      how: ['Open Groceries and tap Edit next to the item.', 'Tap a store under Quick pick (or type a store name), then type the price, like 1.50.', 'Tap + Add a store price for another store. Tap the x to remove one.', 'Tap Save.'],
      know: 'The prices show under the item, and the cheapest one is highlighted in green. The box at the top adds up the cheapest price of each item still to buy, plus what the list would cost at each store. Everyone sees the prices.'
    },
    unreadchat: {
      title: 'Unread chat count',
      what: 'When new chat messages arrive while you are on another tab, a small red number shows on the Chat tab.',
      how: ['Look at the Chat tab at the bottom to see how many messages are waiting.', 'Open Chat. The number on each chat button (Family, Katie, and so on) shows which chat they are in.', 'Open that chat to read them, and the number goes away.'],
      know: 'Your own messages are never counted. The count is private to you and works even if you turned off Send read receipts. More than 9 shows as 9+.'
    },
    editmsg: {
      title: 'Editing a sent message',
      what: 'You can fix a typo or update your own message after sending it.',
      how: ['Press and hold your own message, or tap the three dots next to it.', 'Tap Edit, change the text, and tap Save.'],
      know: 'Everyone in that chat sees the updated text with a small "edited" tag. You can only edit your own messages.'
    }
  };
})();
