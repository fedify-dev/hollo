Hollo logo
==========

<img src="./logo-autocolor.svg" alt="Hollo logo" width="192" height="192">

Hollo takes its name from the Korean word [홀로], meaning “alone” or
“on one's own.”  [Hong Minhee] drew the logo in Inkscape when the project was
new.  It depicts a small, stylized planet with the letters of “Hollo” rising
from its surface like antennas.  The idea is that even when you're alone on
a little planet, your antennas can still connect you with other people.

[홀로]: https://en.wiktionary.org/wiki/%ED%99%80%EB%A1%9C
[Hong Minhee]: https://hongminhee.org/


Variants
--------

All three SVGs use the same drawing on a transparent square canvas.

 -  [*logo.svg*] is the master artwork.  It renders black as a standalone
    image and follows the surrounding text color through `currentColor`
    when used inline.
 -  [*logo-white.svg*] is the fixed white version for dark backgrounds.
 -  [*logo-autocolor.svg*] renders black in light mode and white in dark
    mode, including when loaded through an `<img>` element.  To override
    the color inline, set `--hollo-logo-color` on the SVG.

[*logo.svg*]: ./logo.svg
[*logo-white.svg*]: ./logo-white.svg
[*logo-autocolor.svg*]: ./logo-autocolor.svg


License
-------

The logo is © [Hong Minhee] (洪 民憙) and is licensed under [CC BY-SA 4.0].
All three SVGs include the creator, copyright, and license information in
their metadata.

[CC BY-SA 4.0]: https://creativecommons.org/licenses/by-sa/4.0/
