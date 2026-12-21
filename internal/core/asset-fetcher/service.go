package assetfetcher

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"syscall"
	"time"

	"go.uber.org/ratelimit"

	"github.com/hugojcqs/jxscout/internal/core/errutil"
)

// blockedFetchRanges are refused on connect. Link-local covers the cloud
// metadata endpoints (169.254.169.254, fe80::/10), the usual SSRF pivot.
// Loopback and RFC1918 stay reachable: scanning local/dev targets is the
// normal use of this tool.
var blockedFetchRanges = func() []*net.IPNet {
	cidrs := []string{"169.254.0.0/16", "fe80::/10", "::/128"}
	nets := make([]*net.IPNet, 0, len(cidrs))
	for _, c := range cidrs {
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			panic(err)
		}
		nets = append(nets, n)
	}
	return nets
}()

func checkFetchAddress(address string) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return errutil.Wrap(err, "invalid dial address")
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return nil // not an IP (unix socket etc.)
	}
	for _, n := range blockedFetchRanges {
		if n.Contains(ip) {
			return fmt.Errorf("refusing to fetch link-local address %s", ip)
		}
	}
	return nil
}

// Response is what a target answered, the body decompressed.
type Response struct {
	Status int
	Body   string
	// SourceMap is the SourceMap response header: where the script's map is, when no comment says it.
	SourceMap string
	// Policy is the Content-Security-Policy header. ReportOnly says it is the
	// report-only one, which blocks nothing.
	Policy     string
	ReportOnly bool
	// Fetched says the answer came over the network, so that a header it lacks is known to be absent.
	Fetched bool
}

type AssetFetcher interface {
	// Get waits for the rate limit, then sends one GET.
	Get(ctx context.Context, url string, headers map[string]string) (Response, error)
}

// ErrOutOfScope is what a fetch of a URL outside the scope returns, before anything is sent.
var ErrOutOfScope = errors.New("url is out of scope")

// maxBody bounds one response: the target chooses its size, and it is read whole into memory.
const maxBody = 64 << 20

type assetFetcherImpl struct {
	client      *http.Client
	rateLimiter ratelimit.Limiter
	inScope     func(url string) bool
	headers     map[string]string
}

type AssetFetcherOptions struct {
	RateLimitingMaxRequestsPerMinute int
	RateLimitingMaxRequestsPerSecond int
	// Headers are set on every request, after the caller's own.
	Headers map[string]string
	// InScope judges every URL before it is requested, a redirect's included:
	// the fetcher is the only thing here that sends traffic.
	InScope func(url string) bool
}

func NewAssetFetcher(options AssetFetcherOptions) *assetFetcherImpl {
	// Control runs on the resolved address right before connect, so it also
	// catches DNS names pointing at link-local.
	dialer := &net.Dialer{
		Control: func(network, address string, _ syscall.RawConn) error {
			return checkFetchAddress(address)
		},
	}

	c := &http.Client{
		// Without it one silent server holds a worker for ever.
		Timeout: 60 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if !options.InScope(req.URL.String()) {
				return ErrOutOfScope
			}
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			return nil
		},
		Transport: &http.Transport{
			// HTTP_PROXY, HTTPS_PROXY and NO_PROXY, so the fetches can be sent through a scope-enforcing proxy.
			Proxy:               http.ProxyFromEnvironment,
			TLSHandshakeTimeout: 30 * time.Second,
			DisableKeepAlives:   false,
			DialContext:         dialer.DialContext,

			TLSClientConfig: &tls.Config{
				CipherSuites: []uint16{
					tls.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
					tls.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
					tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
					tls.TLS_AES_128_GCM_SHA256,
					tls.VersionTLS13,
					tls.VersionTLS10,
				},
				InsecureSkipVerify: true, // Disable certificate verification
			},
			DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return (&tls.Dialer{
					NetDialer: dialer,
					Config:    &tls.Config{InsecureSkipVerify: true},
				}).DialContext(ctx, network, addr)
			},
		},
	}

	var rateLimiter ratelimit.Limiter

	if options.RateLimitingMaxRequestsPerMinute != 0 {
		rateLimiter = ratelimit.New(options.RateLimitingMaxRequestsPerMinute, ratelimit.Per(time.Minute))
	} else if options.RateLimitingMaxRequestsPerSecond != 0 {
		rateLimiter = ratelimit.New(options.RateLimitingMaxRequestsPerSecond, ratelimit.Per(time.Second))
	} else {
		rateLimiter = ratelimit.NewUnlimited()
	}

	return &assetFetcherImpl{
		client:      c,
		rateLimiter: rateLimiter,
		inScope:     options.InScope,
		headers:     options.Headers,
	}
}

// Get is a regular HTTP get but handles GZIP and adds headers to avoid being detected as bot.
func (s *assetFetcherImpl) Get(ctx context.Context, url string, headers map[string]string) (Response, error) {
	if !s.inScope(url) {
		return Response{}, ErrOutOfScope
	}

	s.rateLimiter.Take()

	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return Response{}, errutil.Wrap(err, "failed to create request")
	}

	req.Header.Set("accept", "*/*")
	req.Header.Set("accept-language", "en-GB,en-US;q=0.9,en;q=0.8")
	req.Header.Set("sec-fetch-site", "same-origin")
	req.Header.Set("sec-fetch-mode", "cors")
	req.Header.Set("sec-fetch-dest", "script")
	req.Header.Set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36")

	for key, value := range headers {
		req.Header.Set(key, value)
	}

	for key, value := range s.headers {
		req.Header.Set(key, value)
	}
	req.Header.Set("accept-encoding", "gzip")

	resp, err := s.client.Do(req)
	if err != nil {
		return Response{}, errutil.Wrap(err, "failed to perform request")
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil {
		return Response{}, errutil.Wrap(err, "error reading response body")
	}
	if len(body) > maxBody {
		return Response{}, fmt.Errorf("response is larger than %d MB", maxBody>>20)
	}

	// Check if the response is gzipped
	contentEncoding := resp.Header.Get("Content-Encoding")
	isGzipped := strings.Contains(contentEncoding, "gzip")

	// If not marked as gzipped, check for gzip magic number
	if !isGzipped {
		isGzipped = len(body) > 2 && body[0] == 0x1f && body[1] == 0x8b
	}

	// If gzipped, decompress
	if isGzipped {
		reader, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			return Response{}, errutil.Wrap(err, "error creating gzip reader")
		}
		defer reader.Close()

		decompressed, err := io.ReadAll(io.LimitReader(reader, maxBody+1))
		if err != nil {
			return Response{}, errutil.Wrap(err, "error decompressing response body")
		}
		if len(decompressed) > maxBody {
			return Response{}, fmt.Errorf("response is larger than %d MB once decompressed", maxBody>>20)
		}
		body = decompressed
	}

	// X-SourceMap is the name the header had before it was standardised.
	sourceMap := resp.Header.Get("SourceMap")
	if sourceMap == "" {
		sourceMap = resp.Header.Get("X-SourceMap")
	}

	policy, reportOnly := resp.Header.Get("Content-Security-Policy"), false
	if policy == "" {
		policy = resp.Header.Get("Content-Security-Policy-Report-Only")
		reportOnly = policy != ""
	}

	return Response{
		Status: resp.StatusCode, Body: string(body), SourceMap: sourceMap,
		Policy: policy, ReportOnly: reportOnly, Fetched: true,
	}, nil
}
