# Open questions: CTrain operations

These questions refine how CTrain trains are placed. None of them block anything. Each has a **current assumption** that ships as a value in this network's files (`operations.json`, `dispatch.json`, `infrastructure/overrides.json`), whose comment cites the question by number ("OPEN-QUESTIONS #N"). When a question is answered, update the config, move the answer and its source to [README.md](README.md), and leave a one-line pointer here so the numbers stay stable. How long the trains are (3 or 4 cars) is Calgary Transit's feed's [OPEN-QUESTIONS #4](../../feeds/calgary-transit/OPEN-QUESTIONS.md).

Evidence below comes from Calgary Transit's GTFS `20261013-7d453bb2` and OSM (2026-11-29).

1. **Which yard serves which trains, and where do trains lay up overnight?** OSM has three yards: Anderson Garage and Haysboro Storage on the Red Line south, and the Oliver Bowen Maintenance Facility on the Blue Line northeast. It also has two storage tracks beyond each end station.
   - *Assumption:* every run starts and ends at the nearest yard by track distance (`operations.json` → `yard`). Runs that begin at Tuscany or 69 Street therefore run empty from the south or the northeast. Overnight storage on the tail tracks isn't modelled. The Red and Blue Lines share one fleet (`fleets.groups`).
2. **How do trains turn back at the end stations?** The operator changes ends, so turning back takes longer than on the driverless SkyTrain.
   - *Assumption:* a layover of at least 3 minutes (`turnback.minLayoverS`) and 2 minutes to change ends (`turnback.reversalS`). Turnback moves run at half line speed. Trains turn in place at the platform or through the tail tracks, whichever costs less.
3. **How is the CTrain signalled?** It has wayside block signals on its own right of way, and drives on sight with road traffic signals on 7 Avenue downtown.
   - *Assumption:* moving block with an 80 m safety margin (`dispatch.json`; the SkyTrain's CBTC uses 30 m). Fixed blocks and street running aren't modelled. Modelling them would be an issue of its own.
4. **Is the track right where OSM is silent?** OSM has no crossover within 2.5 km of 69 Street, where every Blue Line trip turns back. It tags the two tracks beyond each end station `service=yard`.
   - *Assumption:* there's a crossover between the two tail tracks beyond 69 Street (`infrastructure/added-track.geojson`, placed by guess). The tracks beyond each end station are tail tracks (`overrides.json` → `osm.kinds`). Check both on imagery, and add the crossover to OSM if it's really there.
5. **Why are weekday Red Line trains late at Tuscany?** With these guesses, the dispatcher delays weekday Red Line trains by up to 12 minutes (p95), mostly while they queue to enter Tuscany. Weekends run on time.
   - *Assumption:* none yet. The cause could be the end-station guesses (#2, #4), empty runs from the south (#1), or the timetable's turnback times. Changing the turnback times alone made no difference.
