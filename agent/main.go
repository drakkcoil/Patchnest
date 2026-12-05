package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	if handled, err := runPendingUpdate(os.Args[1:]); handled {
		if err != nil { log.Fatal(err) }
		return
	}
	configPath := flag.String("config", "config.json", "path to the agent configuration file")
	once := flag.Bool("once", false, "register and send one observation, then exit")
	registerOnly := flag.Bool("register-only", false, "register and report agent details without scanning")
	configure := flag.Bool("configure", false, "interactively create or update the agent configuration")
	checkConfig := flag.Bool("check-config", false, "validate the agent configuration and exit")
	showServerURL := flag.Bool("show-server-url", false, "validate configuration and print its server URL")
	showCACertFile := flag.Bool("show-ca-cert-file", false, "validate configuration and print its CA certificate file")
	setCACertFilePath := flag.String("set-ca-cert-file", "", "set the installer candidate's CA certificate file")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("patchnest-agent " + version)
		return
	}
	if *configure {
		if err := configureAgentConfig(*configPath); err != nil { log.Fatal(err) }
		return
	}
	if *setCACertFilePath != "" {
		if err := setCACertFile(*configPath, *setCACertFilePath); err != nil { log.Fatal(err) }
		return
	}
	log.SetPrefix("patchnest-agent: ")
	log.SetFlags(log.LstdFlags | log.LUTC)
	c, err := loadConfig(*configPath)
	if err != nil {
		log.Fatal(err)
	}
	if *checkConfig {
		perScan := uint64(c.MaxHosts)
		if c.totalHosts < perScan { perScan = c.totalHosts }
		fmt.Printf("Configuration is valid: %d allowed addresses, up to %d per scan, scan every %s, update check every %s\n",
			c.totalHosts, perScan, c.interval, c.updateInterval)
		return
	}
	if *showServerURL {
		fmt.Println(c.ServerURL)
		return
	}
	if *showCACertFile {
		fmt.Println(c.CACertFile)
		return
	}
	if handled, err := runPlatformService(c); err != nil {
		log.Fatal(err)
	} else if handled {
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if *registerOnly {
		if err := registerOnlyRun(ctx, c); err != nil { log.Fatal(err) }
		return
	}
	if err := run(ctx, c, *once); err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, errUpdateRestart) {
		log.Fatal(err)
	}
}

func ensureRegistration(ctx context.Context, api *apiClient, c *config, saved *registration) error {
	if saved.AgentID != "" { return nil }
	registered, err := api.register(ctx, c.Name, c.BootstrapKey)
	if err != nil { return err }
	if err := saveRegistration(c.StateFile, registered); err != nil { return err }
	*saved = registered
	c.BootstrapKey = ""
	os.Unsetenv("PATCHNEST_BOOTSTRAP_KEY")
	if saved.SiteName != "" {
		log.Printf("registered agent %s at site %q", saved.AgentID, saved.SiteName)
	} else {
		log.Printf("registered agent %s", saved.AgentID)
	}
	return nil
}

func registerOnlyRun(ctx context.Context, c config) error {
	api, err := newAPIClient(c.ServerURL, c.CACertFile)
	if err != nil { return err }
	saved, err := loadRegistration(c.StateFile)
	if err != nil { return err }
	if err := ensureRegistration(ctx, api, &c, &saved); err != nil { return fmt.Errorf("agent registration failed: %w", err) }
	if err := api.reportStatus(ctx, saved, statusFor(c, "idle", "")); err != nil {
		return fmt.Errorf("agent registration is saved, but initial status report failed: %w", err)
	}
	return nil
}

type scanResult struct {
	hostCount int
	switchCount int
	nextCursor uint64
	nextScope string
	nextSNMPCursor uint64
	err error
}

func scanAndReport(ctx context.Context, local config, api *apiClient, saved registration) scanResult {
	remote, effective, configErr := fetchEffectiveConfig(ctx, local, api, saved)
	return scanAndReportConfigured(ctx, effective, remote, configErr, api, saved)
}

func scanAndReportConfigured(ctx context.Context, c config, remote remoteConfig, configErr error, api *apiClient, saved registration) scanResult {
	if configErr != nil { log.Printf("remote discovery config unavailable: %v", configErr) }
	api.reportEventsBestEffort(ctx, saved, configEvent(remote, configErr))
	if configErr == nil && remote.Discovery != nil {
		api.reportEventsBestEffort(ctx, saved, newAgentEvent("info", "discovery_config", fmt.Sprintf(
			"Web-managed scope revision %d applied: %d network segments, %d authorized addresses, up to %d per scan.",
			remote.Revision, len(c.Networks), c.totalHosts, c.MaxHosts), ""))
	}
	if err := api.reportStatus(ctx, saved, statusFor(c, "idle", "")); err != nil {
		log.Printf("report effective discovery scope: %v", err)
	}
	scope := scanScopeFingerprint(c)
	cursor := saved.ScanCursor
	if saved.ScanScope != "" && saved.ScanScope != scope { cursor = 0 }
	targets, nextCursor := networkWindow(c.ranges, c.totalHosts, cursor, c.MaxHosts)
	api.reportEventsBestEffort(ctx, saved, newAgentEvent("info", "scan_started", fmt.Sprintf(
		"Scan cycle started; %d of %d authorized addresses are scheduled for the host sweep.",
		len(targets), c.totalHosts), ""))
	// Poll switches first so a slow host sweep cannot delay topology evidence.
	// The API accepts switch-only observations; later host-only batches leave the
	// latest switch snapshots intact.
	var switches []switchObservation
	if configErr == nil && remote.SNMP.Enabled && len(remote.SNMP.Targets) > 0 {
		switches = scanSwitches(ctx, c, remote.SNMP)
		events := make([]agentEvent, 0, len(switches)+1)
		for _, sw := range switches { events = append(events, switchPollEvent(sw)) }
		if err := api.submit(ctx, saved, nil, switches); err != nil {
			log.Printf("switch observation failed: %v", err)
			events = append(events, observationFailureEvent(err))
		} else {
			events = append(events, newAgentEvent("info", "observation_sent", fmt.Sprintf(
				"Uploaded %d switch observations to Patchnest.", len(switches)), ""))
		}
		api.reportEventsBestEffort(ctx, saved, events...)
	}
	api.reportEventsBestEffort(ctx, saved, newAgentEvent("info", "scan_started", fmt.Sprintf(
		"Host sweep started for %d authorized addresses.", len(targets)), ""))
	log.Printf("scanning %d of %d authorized addresses", len(targets), c.totalHosts)
	hosts, err := scanHosts(ctx, c, targets)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			api.reportEventsBestEffort(ctx, saved, newAgentEvent("error", "scan_failed",
				"Host sweep stopped before observations could be sent.", ""))
		}
		return scanResult{switchCount: len(switches), nextScope: scope, nextSNMPCursor: saved.SNMPCursor, err: err}
	}
	hostErr := api.submit(ctx, saved, hosts, nil)
	if hostErr != nil {
		api.reportEventsBestEffort(ctx, saved, observationFailureEvent(hostErr))
	} else {
		api.reportEventsBestEffort(ctx, saved, newAgentEvent("info", "observation_sent", fmt.Sprintf(
			"Uploaded %d responding hosts to Patchnest.", len(hosts)), ""))
	}
	// Automatic SNMP runs after the host upload: unreachable devices and slow
	// table walks cannot delay basic inventory. Successful explicit LLDP/CDP
	// neighbors also contribute management addresses inside the active scope.
	auto := scanAutoSNMP(ctx, c, remote.SNMP, hosts, switches, saved.SNMPCursor)
	if configErr == nil && remote.SNMP.Enabled && remote.SNMP.AutoDiscover {
		api.reportEventsBestEffort(ctx, saved, autoSNMPEvent(auto))
		if len(auto.observations) > 0 {
			if submitErr := api.submit(ctx, saved, nil, auto.observations); submitErr != nil {
				api.reportEventsBestEffort(ctx, saved, observationFailureEvent(submitErr))
			} else {
				api.reportEventsBestEffort(ctx, saved, newAgentEvent("info", "observation_sent", fmt.Sprintf(
					"Uploaded %d automatically discovered SNMP observations to Patchnest.", len(auto.observations)), ""))
			}
		}
	}
	return scanResult{hostCount: len(hosts), switchCount: len(switches)+len(auto.observations), nextCursor: nextCursor, nextScope: scope, nextSNMPCursor: auto.nextCursor, err: hostErr}
}

func run(ctx context.Context, c config, once bool) error {
	api, err := newAPIClient(c.ServerURL, c.CACertFile)
	if err != nil { return err }
	saved, err := loadRegistration(c.StateFile)
	if err != nil { return err }
	if c.interval <= 0 { c.interval = defaultScanInterval }
	if c.updateInterval <= 0 { c.updateInterval = defaultUpdateCheckInterval }
	for saved.AgentID == "" {
		if err := ensureRegistration(ctx, api, &c, &saved); err != nil {
			if once { return err }
			log.Printf("registration failed: %v", err)
			if err := waitForNextScan(ctx, c.updateInterval); err != nil { return err }
		}
	}
	if once {
		_ = api.reportStatus(ctx, saved, statusFor(c, "idle", ""))
		result := scanAndReport(ctx, c, api, saved)
		if result.err != nil { return result.err }
		saved.ScanCursor = result.nextCursor
		saved.ScanScope = result.nextScope
		saved.SNMPCursor = result.nextSNMPCursor
		return saveRegistration(c.StateFile, saved)
	}
	// Keep configuration collection independent of the discovery sweep.
	go runConfigBackupLoop(ctx, c, api, saved)
	var updateState updateRuntime
	if err := api.checkManagedUpdate(ctx, saved, c, &updateState); err != nil {
		if errors.Is(err, errUpdateRestart) { return err }
		log.Printf("update check failed: %v", err)
		api.reportEventsBestEffort(ctx, saved, updateFailureEvent(err))
	}
	updateTicker := time.NewTicker(c.updateInterval)
	defer updateTicker.Stop()
	var scanDone chan scanResult
	var scanCancel context.CancelFunc
	var scanTimer *time.Timer
	var scanTimerC <-chan time.Time
	active := c
	startScanWithConfig := func(remote remoteConfig, effective config, configErr error) {
		active = effective
		scanCtx, cancel := context.WithCancel(ctx)
		scanCancel = cancel
		scanDone = make(chan scanResult, 1)
		go func(done chan<- scanResult, identity registration) {
			done <- scanAndReportConfigured(scanCtx, effective, remote, configErr, api, identity)
		}(scanDone, saved)
	}
	startScan := func() {
		remote, effective, configErr := fetchEffectiveConfig(ctx, c, api, saved)
		startScanWithConfig(remote, effective, configErr)
	}
	startScan()
	defer func() {
		if scanCancel != nil { scanCancel() }
		if scanTimer != nil { scanTimer.Stop() }
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-updateTicker.C:
			if err := api.checkManagedUpdate(ctx, saved, active, &updateState); err != nil {
				if errors.Is(err, errUpdateRestart) { return err }
				log.Printf("update check failed: %v", err)
				api.reportEventsBestEffort(ctx, saved, updateFailureEvent(err))
			}
			// A saved web setting can begin a new scan within the regular update
			// check interval instead of waiting for a long scan interval. Never
			// interrupt an active scan; its next cycle will fetch the new revision.
			if scanDone == nil {
				remote, effective, configErr := fetchEffectiveConfigWithPoll(ctx, c, api, saved, true)
				if configErr == nil && remote.Revision != active.appliedConfigRevision {
					if scanTimer != nil { scanTimer.Stop(); scanTimer = nil; scanTimerC = nil }
					startScanWithConfig(remote, effective, nil)
				}
			}
		case result := <-scanDone:
			if result.err != nil && !errors.Is(result.err, context.Canceled) {
				log.Printf("observation failed: %v", result.err)
			} else if result.err == nil {
				next := saved
				next.ScanCursor = result.nextCursor
				next.ScanScope = result.nextScope
				next.SNMPCursor = result.nextSNMPCursor
				if err := saveRegistration(c.StateFile, next); err != nil {
					log.Printf("save scan position: %v", err)
				} else {
					saved = next
				}
				log.Printf("reported %d responding hosts", result.hostCount)
			}
			scanDone = nil
			if scanCancel != nil { scanCancel(); scanCancel = nil }
			scanTimer = time.NewTimer(active.interval)
			scanTimerC = scanTimer.C
		case <-scanTimerC:
			scanTimerC = nil
			scanTimer = nil
			startScan()
		}
	}
}

func waitForNextScan(ctx context.Context, interval time.Duration) error {
	timer := time.NewTimer(interval)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func localHostname() (string, error) {
	hostname, err := os.Hostname()
	if err != nil {
		return "", fmt.Errorf("read local hostname: %w", err)
	}
	return hostname, nil
}
