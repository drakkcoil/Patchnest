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
	configPath := flag.String("config", "config.json", "path to the agent configuration file")
	once := flag.Bool("once", false, "register and send one observation, then exit")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println("patchnest-agent " + version)
		return
	}
	log.SetPrefix("patchnest-agent: ")
	log.SetFlags(log.LstdFlags | log.LUTC)
	c, err := loadConfig(*configPath)
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, c, *once); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatal(err)
	}
}

func run(ctx context.Context, c config, once bool) error {
	api := newAPIClient(c.ServerURL)
	saved, err := loadRegistration(c.StateFile)
	if err != nil {
		return err
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if saved.AgentID == "" {
			registered, registerErr := api.register(ctx, c.Name, c.BootstrapKey)
			err = registerErr
			if err != nil {
				if once {
					return err
				}
				log.Printf("registration failed: %v", err)
				if err := waitForNextScan(ctx, c.interval); err != nil {
					return err
				}
				continue
			}
			if err := saveRegistration(c.StateFile, registered); err != nil {
				return err
			}
			saved = registered
			c.BootstrapKey = ""
			os.Unsetenv("PATCHNEST_BOOTSTRAP_KEY")
			log.Printf("registered agent %s", saved.AgentID)
		}
		log.Printf("scanning %d configured addresses", len(c.targets))
		hosts, err := scanHosts(ctx, c)
		if err == nil {
			var switches []switchObservation
			remote, configErr := api.fetchConfig(ctx, saved)
			if configErr != nil {
				log.Printf("remote discovery config unavailable: %v", configErr)
			} else if remote.SNMP.Enabled {
				switches = scanSwitches(ctx, c, remote.SNMP)
			}
			err = api.submit(ctx, saved, hosts, switches)
		}
		if err != nil {
			if once {
				return err
			}
			log.Printf("observation failed: %v", err)
		} else {
			log.Printf("reported %d responding hosts", len(hosts))
		}
		if once {
			return nil
		}
		if err := waitForNextScan(ctx, c.interval); err != nil {
			return err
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
