package r2store

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
	"github.com/sphericalkat/flare-reflector/syncer/internal/mirror"
)

const (
	multipartThresholdBytes = 50 * 1024 * 1024 // 50 MiB
	multipartPartSizeBytes  = 8 * 1024 * 1024  // 8 MiB (keeps peak memory bounded in containers)
	maxDeleteBatchSize      = 1000
)

// Config configures access to a Cloudflare R2 bucket via its S3-compatible API.
type Config struct {
	AccountID       string
	Bucket          string
	AccessKeyID     string
	SecretAccessKey string
	Endpoint        string // Optional override; defaults to https://<AccountID>.r2.cloudflarestorage.com
}

// Store provides high-level object storage operations against a single R2 bucket.
type Store struct {
	bucket   string
	client   *s3.Client
	uploader *manager.Uploader
}

// New constructs a Store authenticated against Cloudflare R2.
func New(ctx context.Context, cfg Config) (*Store, error) {
	if cfg.Bucket == "" {
		return nil, errors.New("r2store: bucket is required")
	}
	if cfg.AccessKeyID == "" || cfg.SecretAccessKey == "" {
		return nil, errors.New("r2store: access key and secret key are required")
	}

	endpoint := cfg.Endpoint
	if endpoint == "" {
		if cfg.AccountID == "" {
			return nil, errors.New("r2store: account ID or explicit endpoint is required")
		}
		endpoint = fmt.Sprintf("https://%s.r2.cloudflarestorage.com", cfg.AccountID)
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(ctx,
		awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
		),
		awsconfig.WithRegion("auto"),
		awsconfig.WithRetryMaxAttempts(5),
	)
	if err != nil {
		return nil, fmt.Errorf("r2store: load aws config: %w", err)
	}

	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
	})

	uploader := manager.NewUploader(client, func(u *manager.Uploader) {
		u.PartSize = multipartPartSizeBytes
		u.Concurrency = 2
	})

	return &Store{
		bucket:   cfg.Bucket,
		client:   client,
		uploader: uploader,
	}, nil
}

// Get downloads an object by key. Returns (nil, false, nil) if the key does not exist.
func (s *Store) Get(ctx context.Context, key string) ([]byte, bool, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		if isNotFoundError(err) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("r2store: get %q: %w", key, err)
	}
	defer out.Body.Close()

	data, err := io.ReadAll(out.Body)
	if err != nil {
		return nil, false, fmt.Errorf("r2store: read %q: %w", key, err)
	}
	return data, true, nil
}

// Put uploads a stream to key, automatically switching to multipart upload for large objects.
func (s *Store) Put(ctx context.Context, key string, body io.Reader, size int64, contentType string) error {
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	if size >= 0 && size < multipartThresholdBytes {
		input := &s3.PutObjectInput{
			Bucket:        aws.String(s.bucket),
			Key:           aws.String(key),
			Body:          body,
			ContentLength: aws.Int64(size),
			ContentType:   aws.String(contentType),
		}
		if _, err := s.client.PutObject(ctx, input); err != nil {
			return fmt.Errorf("r2store: put %q: %w", key, err)
		}
		return nil
	}

	_, err := s.uploader.Upload(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		Body:        body,
		ContentType: aws.String(contentType),
	})
	if err != nil {
		return fmt.Errorf("r2store: multipart upload %q: %w", key, err)
	}
	return nil
}

// Delete removes keys from R2 in batches of up to 1000.
func (s *Store) Delete(ctx context.Context, keys []string) error {
	for start := 0; start < len(keys); start += maxDeleteBatchSize {
		end := min(start+maxDeleteBatchSize, len(keys))
		batch := keys[start:end]

		objs := make([]types.ObjectIdentifier, 0, len(batch))
		for _, k := range batch {
			objs = append(objs, types.ObjectIdentifier{Key: aws.String(k)})
		}

		out, err := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{
			Bucket: aws.String(s.bucket),
			Delete: &types.Delete{
				Objects: objs,
				Quiet:   aws.Bool(true),
			},
		})
		if err != nil {
			return fmt.Errorf("r2store: delete batch: %w", err)
		}
		if len(out.Errors) > 0 {
			first := out.Errors[0]
			return fmt.Errorf("r2store: delete %q: %s", aws.ToString(first.Key), aws.ToString(first.Message))
		}
	}
	return nil
}

// List returns all objects under prefix.
func (s *Store) List(ctx context.Context, prefix string) ([]mirror.ObjectInfo, error) {
	var result []mirror.ObjectInfo
	paginator := s3.NewListObjectsV2Paginator(s.client, &s3.ListObjectsV2Input{
		Bucket: aws.String(s.bucket),
		Prefix: aws.String(prefix),
	})

	for paginator.HasMorePages() {
		page, err := paginator.NextPage(ctx)
		if err != nil {
			return nil, fmt.Errorf("r2store: list %q: %w", prefix, err)
		}
		for _, obj := range page.Contents {
			var mtime int64
			if obj.LastModified != nil {
				mtime = obj.LastModified.Unix()
			}
			result = append(result, mirror.ObjectInfo{
				Key:          aws.ToString(obj.Key),
				Size:         aws.ToInt64(obj.Size),
				LastModified: mtime,
			})
		}
	}
	return result, nil
}

func isNotFoundError(err error) bool {
	var noSuchKey *types.NoSuchKey
	if errors.As(err, &noSuchKey) {
		return true
	}
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		code := apiErr.ErrorCode()
		return code == "NoSuchKey" || code == "NotFound" || code == "404"
	}
	return false
}
