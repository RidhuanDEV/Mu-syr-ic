package music

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
	"github.com/google/uuid"
)

const (
	mediaPrefix           = "media"
	enginePrefix          = "engine"
	remoteMediaManifest   = "remote_media.json"
	defaultPresignTTL     = 15 * time.Minute
	maxEngineFileBytes    = 32 << 20
)

var (
	engineStateFiles = []string{"history.db", "settings.json", remoteMediaManifest}
	mediaContentType = map[string]string{
		".m4a": "audio/mp4",
		".jpg": "image/jpeg",
		".lrc": "text/plain; charset=utf-8",
	}
)

type ObjectStoreConfig struct {
	Endpoint     string
	Region       string
	Bucket       string
	AccessKey    string
	SecretKey    string
	PresignTTL   time.Duration
	UsePathStyle bool
}

type remoteMediaMeta struct {
	SizeBytes int64 `json:"size_bytes"`
	HasCover  bool  `json:"has_cover"`
	HasLyrics bool  `json:"has_lyrics"`
}

// ObjectStore persists per-user engine state (history.db, settings.json, remote_media.json)
// and relays media files (.m4a/.jpg/.lrc) via S3-compatible object storage (Cloudflare R2).
// Prefixes stay separated so a lifecycle rule can expire "media/" while keeping "engine/" intact.
type ObjectStore struct {
	client     *s3.Client
	presigner  *s3.PresignClient
	bucket     string
	presignTTL time.Duration

	mu       sync.Mutex
	restored map[string]bool
	locks    map[string]*sync.Mutex
}

func NewObjectStore(cfg ObjectStoreConfig) (*ObjectStore, error) {
	if strings.TrimSpace(cfg.Endpoint) == "" || strings.TrimSpace(cfg.Bucket) == "" ||
		strings.TrimSpace(cfg.AccessKey) == "" || strings.TrimSpace(cfg.SecretKey) == "" {
		return nil, errors.New("object storage requires endpoint, bucket, access key, and secret key")
	}
	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "auto"
	}
	ttl := cfg.PresignTTL
	if ttl <= 0 {
		ttl = defaultPresignTTL
	}
	endpoint := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	awsCfg := aws.Config{
		Region: region,
		Credentials: credentials.NewStaticCredentialsProvider(
			strings.TrimSpace(cfg.AccessKey),
			strings.TrimSpace(cfg.SecretKey),
			"",
		),
		// Required for Cloudflare R2 compatibility so SDK does not force AWS-only CRC32 headers.
		RequestChecksumCalculation:  aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation:  aws.ResponseChecksumValidationWhenRequired,
	}
	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = cfg.UsePathStyle
	})
	return &ObjectStore{
		client:     client,
		presigner:  s3.NewPresignClient(client),
		bucket:     strings.TrimSpace(cfg.Bucket),
		presignTTL: ttl,
		restored:   map[string]bool{},
		locks:      map[string]*sync.Mutex{},
	}, nil
}

func (o *ObjectStore) userLock(userID string) *sync.Mutex {
	o.mu.Lock()
	defer o.mu.Unlock()
	m := o.locks[userID]
	if m == nil {
		m = &sync.Mutex{}
		o.locks[userID] = m
	}
	return m
}

func mediaObjectKey(userID, rel string) (string, string, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return "", "", errors.New("invalid user id")
	}
	clean, err := CleanTrackPath(rel, ".m4a", ".jpg", ".lrc")
	if err != nil {
		return "", "", err
	}
	return mediaPrefix + "/" + userID + "/" + clean, clean, nil
}

func engineObjectKey(userID, filename string) (string, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return "", errors.New("invalid user id")
	}
	for _, allowed := range engineStateFiles {
		if filename == allowed {
			return enginePrefix + "/" + userID + "/" + filename, nil
		}
	}
	return "", errors.New("unsupported engine state file")
}

func isNotFoundError(err error) bool {
	if err == nil {
		return false
	}
	var notFound *types.NotFound
	var noSuchKey *types.NoSuchKey
	if errors.As(err, &notFound) || errors.As(err, &noSuchKey) {
		return true
	}
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		code := apiErr.ErrorCode()
		return code == "NotFound" || code == "NoSuchKey" || code == "404"
	}
	return false
}

// RestoreEngine fetches a user's persistent engine files from object storage once per process.
func (o *ObjectStore) RestoreEngine(ctx context.Context, userID, dataDir string) error {
	if o == nil {
		return nil
	}
	if _, err := uuid.Parse(userID); err != nil {
		return errors.New("invalid user id")
	}
	lock := o.userLock(userID)
	lock.Lock()
	defer lock.Unlock()

	o.mu.Lock()
	done := o.restored[userID]
	o.mu.Unlock()
	if done {
		return nil
	}

	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return fmt.Errorf("create engine dir: %w", err)
	}
	for _, name := range engineStateFiles {
		dst := filepath.Join(dataDir, name)
		if info, err := os.Stat(dst); err == nil && info.Mode().IsRegular() {
			continue
		}
		key, err := engineObjectKey(userID, name)
		if err != nil {
			return err
		}
		if err := o.downloadToFile(ctx, key, dst, maxEngineFileBytes); err != nil {
			if isNotFoundError(err) {
				continue
			}
			return fmt.Errorf("restore %s: %w", name, err)
		}
	}
	o.mu.Lock()
	o.restored[userID] = true
	o.mu.Unlock()
	return nil
}

// SaveEngine uploads a user's persistent engine files to object storage.
func (o *ObjectStore) SaveEngine(ctx context.Context, userID, dataDir string) error {
	if o == nil {
		return nil
	}
	lock := o.userLock(userID)
	lock.Lock()
	defer lock.Unlock()
	return o.saveEngineUnlocked(ctx, userID, dataDir)
}

func (o *ObjectStore) saveEngineUnlocked(ctx context.Context, userID, dataDir string) error {
	for _, name := range engineStateFiles {
		src := filepath.Join(dataDir, name)
		info, err := os.Stat(src)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if !info.Mode().IsRegular() {
			continue
		}
		key, err := engineObjectKey(userID, name)
		if err != nil {
			return err
		}
		contentType := "application/octet-stream"
		if strings.HasSuffix(name, ".json") {
			contentType = "application/json"
		}
		if err := o.uploadFile(ctx, key, src, contentType); err != nil {
			return fmt.Errorf("save %s: %w", name, err)
		}
	}
	return nil
}

// HeadMedia checks whether a user's media object currently exists in object storage.
func (o *ObjectStore) HeadMedia(ctx context.Context, userID, rel string) (bool, error) {
	if o == nil {
		return false, nil
	}
	key, _, err := mediaObjectKey(userID, rel)
	if err != nil {
		return false, err
	}
	_, err = o.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(o.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		if isNotFoundError(err) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// PresignMediaGet validates ownership, confirms object existence, and returns a short-lived GET URL.
func (o *ObjectStore) PresignMediaGet(ctx context.Context, userID, rel string) (string, error) {
	key, clean, err := mediaObjectKey(userID, rel)
	if err != nil {
		return "", err
	}
	exists, err := o.HeadMedia(ctx, userID, clean)
	if err != nil {
		return "", err
	}
	if !exists {
		return "", os.ErrNotExist
	}
	ext := strings.ToLower(path.Ext(clean))
	ct := mediaContentType[ext]
	input := &s3.GetObjectInput{
		Bucket: aws.String(o.bucket),
		Key:    aws.String(key),
	}
	if ct != "" {
		input.ResponseContentType = aws.String(ct)
	}
	res, err := o.presigner.PresignGetObject(ctx, input, s3.WithPresignExpires(o.presignTTL))
	if err != nil {
		return "", err
	}
	return res.URL, nil
}

// DownloadMediaFile copies a single media object from object storage into a local file.
func (o *ObjectStore) DownloadMediaFile(ctx context.Context, userID, rel, dst string) error {
	key, _, err := mediaObjectKey(userID, rel)
	if err != nil {
		return err
	}
	return o.downloadToFile(ctx, key, dst, 256<<20)
}

// UploadMediaFile uploads a single local media file to object storage.
func (o *ObjectStore) UploadMediaFile(ctx context.Context, userID, rel, src string) error {
	key, clean, err := mediaObjectKey(userID, rel)
	if err != nil {
		return err
	}
	ct := mediaContentType[strings.ToLower(path.Ext(clean))]
	if ct == "" {
		ct = "application/octet-stream"
	}
	return o.uploadFile(ctx, key, src, ct)
}

// DeleteMedia removes the given media relative paths from object storage (missing objects are ignored).
func (o *ObjectStore) DeleteMedia(ctx context.Context, userID string, rels []string) error {
	if o == nil {
		return nil
	}
	seen := map[string]struct{}{}
	for _, rel := range rels {
		key, _, err := mediaObjectKey(userID, rel)
		if err != nil {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		_, err = o.client.DeleteObject(ctx, &s3.DeleteObjectInput{
			Bucket: aws.String(o.bucket),
			Key:    aws.String(key),
		})
		if err != nil && !isNotFoundError(err) {
			return err
		}
	}
	return nil
}

// UploadAndEvictMedia uploads all completed .m4a/.jpg/.lrc files under musicDir to object storage,
// records per-track metadata in engine/remote_media.json, uploads engine state, and then deletes
// the uploaded local media files so stateless containers stay small.
func (o *ObjectStore) UploadAndEvictMedia(ctx context.Context, userID, musicDir, dataDir string) error {
	if o == nil {
		return nil
	}
	lock := o.userLock(userID)
	lock.Lock()
	defer lock.Unlock()

	type localFile struct {
		rel  string
		full string
		ext  string
		size int64
	}
	var files []localFile
	present := map[string]int64{}

	if _, err := os.Stat(musicDir); err == nil {
		err = filepath.WalkDir(musicDir, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == ".musyric-partial" {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(d.Name()))
			if _, ok := mediaContentType[ext]; !ok {
				return nil
			}
			relOS, err := filepath.Rel(musicDir, p)
			if err != nil {
				return err
			}
			rel := filepath.ToSlash(relOS)
			clean, err := CleanTrackPath(rel, ".m4a", ".jpg", ".lrc")
			if err != nil {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			files = append(files, localFile{rel: clean, full: p, ext: ext, size: info.Size()})
			present[clean] = info.Size()
			return nil
		})
		if err != nil {
			return fmt.Errorf("scan music dir: %w", err)
		}
	}

	// Upload media files first; abort before evicting local files if any upload fails.
	for _, f := range files {
		key, _, err := mediaObjectKey(userID, f.rel)
		if err != nil {
			return err
		}
		if err := o.uploadFile(ctx, key, f.full, mediaContentType[f.ext]); err != nil {
			return fmt.Errorf("upload %s: %w", f.rel, err)
		}
	}

	manifestPath := filepath.Join(dataDir, remoteMediaManifest)
	manifest := readRemoteMediaManifest(manifestPath)
	for _, f := range files {
		if f.ext == ".m4a" {
			lrcRel := strings.TrimSuffix(f.rel, path.Ext(f.rel)) + ".lrc"
			coverRel := path.Join(path.Dir(f.rel), "cover.jpg")
			lrcSize, hasLyrics := present[lrcRel]
			_, hasCover := present[coverRel]
			prev := manifest[f.rel]
			manifest[f.rel] = remoteMediaMeta{
				SizeBytes: f.size + lrcSize,
				HasCover:  hasCover || prev.HasCover,
				HasLyrics: hasLyrics || prev.HasLyrics,
			}
		} else if f.ext == ".lrc" {
			trackRel := strings.TrimSuffix(f.rel, ".lrc") + ".m4a"
			if prev, ok := manifest[trackRel]; ok {
				prev.HasLyrics = true
				manifest[trackRel] = prev
			}
		}
	}
	if err := writeRemoteMediaManifest(manifestPath, manifest); err != nil {
		return fmt.Errorf("write remote media manifest: %w", err)
	}
	if err := o.saveEngineUnlocked(ctx, userID, dataDir); err != nil {
		return err
	}

	// Evict only after every media file and the updated engine state are safely stored in R2.
	for _, f := range files {
		_ = os.Remove(f.full)
	}
	pruneEmptyDirs(musicDir)
	return nil
}

// UpdateRemoteLyricsMeta updates has_lyrics in remote_media.json for one track.
func (o *ObjectStore) UpdateRemoteLyricsMeta(dataDir, trackRel string, hasLyrics bool) error {
	manifestPath := filepath.Join(dataDir, remoteMediaManifest)
	manifest := readRemoteMediaManifest(manifestPath)
	if entry, ok := manifest[trackRel]; ok {
		entry.HasLyrics = hasLyrics
		manifest[trackRel] = entry
		return writeRemoteMediaManifest(manifestPath, manifest)
	}
	return nil
}

func (o *ObjectStore) uploadFile(ctx context.Context, key, src, contentType string) error {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	_, err = o.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        aws.String(o.bucket),
		Key:           aws.String(key),
		Body:          f,
		ContentLength: aws.Int64(info.Size()),
		ContentType:   aws.String(contentType),
	})
	return err
}

func (o *ObjectStore) downloadToFile(ctx context.Context, key, dst string, maxBytes int64) error {
	out, err := o.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(o.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		return err
	}
	defer out.Body.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
		return err
	}
	part := dst + ".part"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	limited := io.LimitReader(out.Body, maxBytes+1)
	n, copyErr := io.Copy(f, limited)
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(part)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(part)
		return closeErr
	}
	if n > maxBytes {
		_ = os.Remove(part)
		return errors.New("object exceeds maximum allowed size")
	}
	return os.Rename(part, dst)
}

func readRemoteMediaManifest(p string) map[string]remoteMediaMeta {
	raw, err := os.ReadFile(p)
	if err != nil {
		return map[string]remoteMediaMeta{}
	}
	var out map[string]remoteMediaMeta
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return map[string]remoteMediaMeta{}
	}
	return out
}

func writeRemoteMediaManifest(p string, m map[string]remoteMediaMeta) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		return err
	}
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	part := p + ".part"
	if err := os.WriteFile(part, data, 0o600); err != nil {
		return err
	}
	return os.Rename(part, p)
}

func pruneEmptyDirs(root string) {
	var dirs []string
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() || p == root || d.Name() == ".musyric-partial" {
			return nil
		}
		dirs = append(dirs, p)
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		entries, err := os.ReadDir(dirs[i])
		if err == nil && len(entries) == 0 {
			_ = os.Remove(dirs[i])
		}
	}
}
