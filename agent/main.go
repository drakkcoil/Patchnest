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
		fmt.Printf("Configuration is valid: %d allowed addresses, scan every %s, update check every %s\n", len(c.targets), c.interval, c.updateInterval)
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
	err error
}

func scanAndReport(ctx context.Context, c config, api *apiClient, saved registration) scanResult {
	log.Printf("scanning %d configured addresses", len(c.targets))
	hosts, err := scanHosts(ctx, c)
	if err != nil { return scanResult{err: err} }
	var switches []switchObservation
	remote, configErr := api.fetchConfig(ctx, saved)
	if configErr != nil {
		log.Printf("remote discovery config unavailable: %v", configErr)
	} else if remote.SNMP.Enabled {
		switches = scanSwitches(ctx, c, remote.SNMP)
	}
	err = api.submit(ctx, saved, hosts, switches)
	return scanResult{hostCount: len(hosts), err: err}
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
		return scanAndReport(ctx, c, api, saved).err
	}
	var updateState updateRuntime
	if err := api.checkManagedUpdate(ctx, saved, c, &updateState); err != nil {
		if errors.Is(err, errUpdateRestart) { return err }
		log.Printf("update check failed: %v", err)
	}
	updateTicker := time.NewTicker(c.updateInterval)
	defer updateTicker.Stop()
	var scanDone chan scanResult
	var scanCancel context.CancelFunc
	var scanTimer *time.Timer
	var scanTimerC <-chan time.Time
	startScan := func() {
		scanCtx, cancel := context.WithCancel(ctx)
		scanCancel = cancel
		scanDone = make(chan scanResult, 1)
		go func(done chan<- scanResult) { done <- scanAndReport(scanCtx, c, api, saved) }(scanDone)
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
			if err := api.checkManagedUpdate(ctx, saved, c, &updateState); err != nil {
				if errors.Is(err, errUpdateRestart) { return err }
				log.Printf("update check failed: %v", err)
			}
		case result := <-scanDone:
			if result.err != nil && !errors.Is(result.err, context.Canceled) {
				log.Printf("observation failed: %v", result.err)
			} else if result.err == nil {
				log.Printf("reported %d responding hosts", result.hostCount)
			}
			scanDone = nil
			if scanCancel != nil { scanCancel(); scanCancel = nil }
			scanTimer = time.NewTimer(c.interval)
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
