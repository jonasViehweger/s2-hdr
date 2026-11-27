# Frontend

The Frontend should be focused on the task of building good looking desktop wallpapers.

To do that I envision a split into two: 

1. Exploration (Viewfinder)
2. Export (Trigger)

During exploration we don't want to get full resolution images, lower resolution should work for quick prototyping. This lower resolution should be enough to tweak gamma and gain, etc.

Only when the low res looks good, the full desktop wallpaper needs to be fetched and assembled.

## Exploration

A very basic satellite imagery browser. Copernicus Browser is open source: https://github.com/eu-cdse/copernicus-browser

We might be able to lift parts from it. The minimum functionality I would like it to have is a very basic calendar, we can start just with a next and previous button, which should show the next/previous acquisition for the zoomed in location. By default it should not filter out cloudy acquisitions.

I think we probably want to use the STAC catalog to find acquisitions.

There should also be an option to choose Sentinel L1C or L2A. 

During exploration we should already give a "viewfinder" maybe we can just overlay the desired ratio (16:9, or whatever else is popular on screens) on the map where we show the satellite imagery. 

We should also let them pick the resolution, and show a warning if they zoom in too much, which would lead to blocky/pixely results due to the 10x10m Sentinel-2 pixel resolution. We need to actually calculate when that point is depending on the chosen resolution.

The imagery shown in the interactive map can just be 8 bit rgb, once they are happy with the chosen acquisition and framing they can lock it in, then a full uint16 preview will be gotten, where gain and other things can be tweaked. When they are happy with that they can generate the full desktop wallpaper.