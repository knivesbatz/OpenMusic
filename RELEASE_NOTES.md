# OpenSpot 2.5.1

YouTube Music, Plex and your local files in one app.

## New in 2.5.1
Bug fixes, most of them in the player:
- **Paused on screen, still playing:** pressing Next on the last song changed the buttons but the
  music went on. It stops now.
- **Pausing while a song loads** keeps it paused; it used to start anyway. The song before it also
  goes quiet at once instead of playing on under the new title, where it could skip a song.
- **Sleep timer, "End of track"** works: the next song used to start regardless.
- **After a restart** a song or podcast goes on from where it was, and Shuffle can still be turned
  off to get the original order back.
- If the next song's stream can't be fetched ahead of time, it's asked for once, not four times a second.
- Cancel works on YouTube downloads that are still waiting, and failed ones retry with a fresh
  YouTube session.
- Phones: the first tap on the mini player after a swipe works; very long queues open without
  freezing; an interrupted swipe no longer leaves the song screen or a menu stuck halfway.
- Android: swiping the app away always stops the music, and the notification's buttons still work
  after Android has closed the app's screen.

## New in 2.5.0
- **Download a whole podcast.** A show's page has a "Download all" button for every episode. It asks
  first when there are more than 10, turns green once they're all here, and pressed again removes
  them. Downloaded episodes show the green arrow.
- **Podcasts list every episode.** Only the newest 20 or so were shown; the rest now load right
  after the page opens.
- Removing downloads that are still waiting really stops them. YouTube ones carried on in the
  background and left files behind.

## New in 2.4.1
- **Fixed two songs playing at once on Android.** When Android closed the app's screen while music
  kept playing, opening the app again started a second player: the old song went on in the
  background (and the notification stayed on it) while the app played another, and the old one
  stopped partway through when Android cleaned it up. The newly opened app now stops the old
  player, and the notification always follows the app you see.
- **New home screen widget: Cover.** The playing song's cover in a circle, with play/pause and a
  heart to like the song (like Symfonium's). Long-press the home screen → Widgets → OpenSpot.

## New in 2.4.0
Android feels more like Spotify's app:
- **Pages slide.** A page you open slides in from the right; Back slides the last one back in,
  scrolled to where you left it (on desktop too). The Home, Search and Library tabs cross-fade.
- **The song screen follows your finger.** Pull it down to close it, swipe the cover left or right
  to skip to the next or previous song.
- **Pages scroll on under the mini player and the tabs**, which fade to black over them.
- **Cleaner song rows:** title and artist, then •••, without the heart column.
- The cover's colour reaches the top of playlist pages, and the cover no longer keeps an "edit"
  layer after a tap. The mini player rises in when a song starts.

## New in 2.3.3
- **Discography like Spotify's.** An artist's "Show all" page now has a filter menu (All, Albums,
  Singles and EPs, Compilations), a Release date / Title sort and a grid or list view. The list
  shows each release with its songs. Cards say what each release is ("2026 • Album"), and the
  back button returns to the artist.
- The "ORIGINAL" quality tag next to the player's controls is gone.
- **Shuffle starts on a random song.** With shuffle on, a playlist's, album's or artist's play button
  always began with the first song; now it starts anywhere, like Spotify.

## New in 2.3.2
- **"Always show Plex albums" shows their covers.** With the Plex service switched off, the Plex
  albums an artist override added had blank covers.
- **No more duplicate albums and songs** on artist pages that combine services. An album YouTube
  dates by its reissue and Plex by its original release (or a song a few seconds longer on one side)
  now shows once, as the copy that plays best. Your own files of an added album replace it too.

## New in 2.3.1
- YouTube downloads (and Premium-only songs played directly) work again: in 2.3.0 every one
  failed with "Request failed with status code 400" for signed-in users.

## New in 2.3.0
- **Pin playlists and folders** to the top of Your Library, like Spotify: right-click (or •••) →
  Pin playlist. Pinned items stay first whatever the sort, with a green pin, up to four. Unpin
  playlist puts it back.
- **Premium-only songs play and download.** YouTube's embedded player won't play some Premium-only
  songs in other apps, even when you're signed in ("only available to Music Premium members").
  When it refuses a song, OpenSpot now plays its audio directly as your signed-in account instead.
  Downloads use your account too.

## New in 2.2.1
- **Downloads are marked like Spotify:** a green arrow next to every downloaded song, a green
  download button on a downloaded playlist or album (press it again to remove the download), and
  the arrow next to downloaded playlists and albums in Your Library. It pulses while songs are
  still downloading.

## New in 2.2.0
- **Download YouTube Music songs** for offline listening, like Plex songs: Download in a song's,
  album's or playlist's menu (or the download button on a playlist or album). They play from disk
  and show under Downloads. Based on [ytspot](https://github.com/Chaitanya-Shahare/ytspot)'s
  downloader.

## New in 2.1.1
- The YTSpot / PLEXSpot import is gone: OpenSpot no longer looks for, removes or imports from the
  retired 1.x apps.

## New in 2.1.0
- **Always show Plex / YouTube Music albums, per artist.** An artist page's ••• menu (next to
  Follow) can keep the other service's albums of that artist on the page, until you turn it off.
  It works even while that service is switched off in Settings (Plex still needs you signed in),
  and those albums play.
- Phones: no empty player bar at the bottom while nothing is playing.

## OpenSpot 2.0
- **YouTube Music and Plex together.** Sign in to either or both. Turn each one on or off in
  Settings → Services.
- **Combined search, Home, Your Library and Liked Songs** across both services.
- **One page per artist.** With both services on, an artist's YouTube Music, Plex and local songs
  and albums are on one page, without duplicates.
- **"Already added" warning** before adding a song a playlist already has.
- **Mixed queues.** Plex and YouTube songs play one after another.
- **F / Ctrl+F** opens Search in playlist.
