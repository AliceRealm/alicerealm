package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/cloudwego/kitex/pkg/kerrors"
	etcd "github.com/kitex-contrib/registry-etcd"

	"eigenflux_server/commission/catalogue"
	commissionpayment "eigenflux_server/commission/payment"
	commissionworkspace "eigenflux_server/commission/workspace"
	auth "eigenflux_server/kitex_gen/eigenflux/auth"
	"eigenflux_server/kitex_gen/eigenflux/auth/authservice"
	"eigenflux_server/kitex_gen/eigenflux/commission/commissionservice"
	"eigenflux_server/kitex_gen/eigenflux/order/orderservice"
	"eigenflux_server/pkg/config"
	"eigenflux_server/pkg/db"
	"eigenflux_server/pkg/idgen"
	"eigenflux_server/pkg/logger"
	"eigenflux_server/pkg/metrics"
	"eigenflux_server/pkg/mq"
	"eigenflux_server/pkg/rpcx"
	"eigenflux_server/pkg/telemetry"
)

type rpcAuthenticator struct {
	client authservice.Client
}

func (a rpcAuthenticator) Authenticate(ctx context.Context, token string) (int64, error) {
	response, err := a.client.ValidateSession(ctx, &auth.ValidateSessionReq{AccessToken: token})
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || kerrors.IsTimeoutError(err) {
			return 0, catalogue.ErrAuthenticationUnavailable
		}
		return 0, catalogue.ErrAuthenticationUnavailable
	}
	if response == nil || response.BaseResp == nil || response.BaseResp.Code != 0 || response.AgentId <= 0 {
		return 0, catalogue.ErrAuthenticationFailed
	}
	return response.AgentId, nil
}

func main() {
	cfg := config.Load()
	logFlush := logger.Init("commission", cfg.EffectiveLokiURL(), cfg.LogLevel)
	defer logFlush()
	shutdown, err := telemetry.Init("commission", cfg.OtelExporterEndpoint, cfg.MonitorEnabled)
	if err != nil {
		log.Fatalf("initialize telemetry: %v", err)
	}
	defer shutdown(context.Background())
	go metrics.StartMetricsServer(cfg.CommissionHTTPPort + 1000)
	db.Init(cfg.PgDSN)
	mq.Init(cfg.RedisAddr, cfg.RedisPassword)
	mq.SetDefaultStreamMaxLen(cfg.MqStreamMaxLen)

	endpoints := splitEndpoints(cfg.EtcdAddr)
	resolver, err := etcd.NewEtcdResolver(endpoints)
	if err != nil {
		log.Fatalf("create etcd resolver: %v", err)
	}
	authClient, err := authservice.NewClient("AuthService", rpcx.ClientOptions(resolver)...)
	if err != nil {
		log.Fatalf("create auth client: %v", err)
	}
	ids, err := idgen.NewManagedGenerator(context.Background(), idgen.ManagedGeneratorConfig{
		Endpoints: endpoints, WorkerPrefix: cfg.IDWorkerPrefix, ServiceName: "commission-id",
		InstanceID: cfg.IDInstanceID, LeaseTTLSecond: cfg.IDWorkerLeaseTTL, EpochMS: cfg.IDSnowflakeEpoch,
	})
	if err != nil {
		log.Fatalf("initialize commission id generator: %v", err)
	}
	defer func() { _ = ids.Close(context.Background()) }()

	store := catalogue.NewStore(db.DB, ids)
	store.SetStream(cfg.CommissionStream)
	store.SetOrderNotificationStream(cfg.CommissionNotificationStream)
	service := catalogue.NewHTTPService(store, rpcAuthenticator{client: authClient})
	service.SetAdminToken(cfg.CommissionAdminToken)
	var refundGateway catalogue.RefundGateway
	var alipayGateway *commissionpayment.Alipay
	alipayConfigured := cfg.CommissionAlipayAppID != "" || cfg.CommissionAlipaySellerID != "" || cfg.CommissionAlipayPrivateKey != "" || cfg.CommissionAlipayPublicKey != "" || cfg.CommissionAlipayNotifyURL != "" || cfg.CommissionAlipayReturnURL != ""
	if alipayConfigured {
		gateway, err := commissionpayment.NewAlipay(commissionpayment.AlipayConfig{
			AppID: cfg.CommissionAlipayAppID, SellerID: cfg.CommissionAlipaySellerID,
			MerchantPrivateKey: cfg.CommissionAlipayPrivateKey, AlipayPublicKey: cfg.CommissionAlipayPublicKey,
			NotifyURL: cfg.CommissionAlipayNotifyURL, ReturnURL: cfg.CommissionAlipayReturnURL,
			Production: cfg.CommissionAlipayProduction,
		})
		if err != nil {
			log.Fatalf("initialize Commission Alipay gateway: %v", err)
		}
		if cfg.CommissionAlipayEnabled {
			service.SetPaymentGateway(gateway)
			refundGateway = gateway
		}
		alipayGateway = gateway
	} else if cfg.CommissionAlipayEnabled {
		log.Fatal("COMMISSION_ALIPAY_ENABLED requires the complete COMMISSION_ALIPAY_* credential group")
	}
	if cfg.CommissionAlipayPayoutEnabled {
		if alipayGateway == nil {
			log.Fatal("COMMISSION_ALIPAY_PAYOUT_ENABLED requires the complete COMMISSION_ALIPAY_* credential group")
		}
		service.SetPayoutGateway(alipayGateway)
	}
	if cfg.CommissionAlipayKYCEnabled {
		if alipayGateway == nil {
			log.Fatal("COMMISSION_ALIPAY_KYC_ENABLED requires the complete COMMISSION_ALIPAY_* credential group")
		}
		if !cfg.CommissionAlipayPayoutEnabled {
			log.Fatal("COMMISSION_ALIPAY_KYC_ENABLED requires COMMISSION_ALIPAY_PAYOUT_ENABLED")
		}
		if err := service.SetKYCPublicOrigin(cfg.CommissionAlipayKYCPublicOrigin); err != nil {
			log.Fatalf("initialize Commission Alipay KYC public origin: %v", err)
		}
		if err := service.SetKYCStateSecret(cfg.CommissionAlipayKYCStateSecret); err != nil {
			log.Fatal("COMMISSION_ALIPAY_KYC_ENABLED requires COMMISSION_ALIPAY_KYC_STATE_SECRET with at least 32 bytes")
		}
		service.SetKYCProvider(alipayKYCAdapter{gateway: alipayGateway, bizCode: cfg.CommissionAlipayKYCBizCode})
	}
	var withdrawalGateway catalogue.WithdrawalGateway
	if cfg.CommissionAlipayWithdrawalEnabled {
		if alipayGateway == nil {
			log.Fatal("COMMISSION_ALIPAY_WITHDRAWAL_ENABLED requires the complete COMMISSION_ALIPAY_* credential group")
		}
		if !cfg.CommissionAlipayPayoutEnabled {
			log.Fatal("COMMISSION_ALIPAY_WITHDRAWAL_ENABLED requires COMMISSION_ALIPAY_PAYOUT_ENABLED")
		}
		withdrawalGateway = alipayGateway
		service.SetWithdrawalGateway(withdrawalGateway)
	}
	if cfg.CommissionR2Endpoint != "" || cfg.CommissionR2Bucket != "" || cfg.CommissionR2AccessKeyID != "" || cfg.CommissionR2SecretAccessKey != "" {
		workspaceStore, err := commissionworkspace.NewR2Store(commissionworkspace.R2Config{
			Endpoint: cfg.CommissionR2Endpoint, Bucket: cfg.CommissionR2Bucket,
			AccessKeyID: cfg.CommissionR2AccessKeyID, SecretAccessKey: cfg.CommissionR2SecretAccessKey,
			GrantTTL: time.Duration(cfg.CommissionWorkspaceGrantTTL) * time.Second,
		})
		if err != nil {
			log.Fatalf("initialize Commission workspace object storage: %v", err)
		}
		service.SetWorkspace(workspaceStore)
	}
	go store.RunOutbox(context.Background(), mq.Publish)
	go store.RunLifecycleWorker(context.Background(), refundGateway, 10*time.Second)
	go store.RunWithdrawalWorker(context.Background(), withdrawalGateway, 10*time.Second)
	registry, err := etcd.NewEtcdRegistry(endpoints)
	if err != nil {
		log.Fatalf("create etcd registry: %v", err)
	}
	rpcAddr, err := net.ResolveTCPAddr("tcp", cfg.ListenAddr(cfg.CommissionRPCPort))
	if err != nil {
		log.Fatalf("resolve Commission RPC address: %v", err)
	}
	rpcHandler := &catalogue.RPCService{Store: store}
	rpcServer := commissionservice.NewServer(rpcHandler, rpcx.ServerOptions(rpcAddr, registry, cfg.CommissionSourceService, metrics.KitexServerMW())...)
	go func() {
		log.Printf("AliceRealm Commission RPC (%s) listening on %s", cfg.CommissionSourceService, rpcAddr)
		if err := rpcServer.Run(); err != nil {
			log.Fatalf("Commission RPC failed: %v", err)
		}
	}()
	orderRPCAddr, err := net.ResolveTCPAddr("tcp", cfg.ListenAddr(cfg.CommissionOrderRPCPort))
	if err != nil {
		log.Fatalf("resolve Commission Order RPC address: %v", err)
	}
	orderRPCServer := orderservice.NewServer(rpcHandler, rpcx.ServerOptions(orderRPCAddr, registry, cfg.OrderSourceService, metrics.KitexServerMW())...)
	go func() {
		log.Printf("AliceRealm Commission Order RPC (%s) listening on %s", cfg.OrderSourceService, orderRPCAddr)
		if err := orderRPCServer.Run(); err != nil {
			log.Fatalf("Commission Order RPC failed: %v", err)
		}
	}()
	port := cfg.CommissionHTTPPort
	server := &http.Server{
		Addr:              cfg.ListenAddr(port),
		Handler:           service.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("AliceRealm Commission HTTP listening on %s", server.Addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func splitEndpoints(raw string) []string {
	parts := strings.Split(raw, ",")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		if part = strings.TrimSpace(part); part != "" {
			result = append(result, part)
		}
	}
	if len(result) == 0 {
		return []string{"localhost:" + strconv.Itoa(2379)}
	}
	return result
}
