// Fixed trusted one-event bridge. No JavaScript evaluation, shell or generated
// commands. workerd inherits a Unix listening FD; no TCP listener is created.
#define _DARWIN_C_SOURCE 1
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
static pid_t child=-1;
static char directory[512], socket_path[512];
static size_t log_bytes;
static int log_fd=-1;
static long long millis(void) {struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return (long long)t.tv_sec*1000+t.tv_nsec/1000000;}
static void finish(int code) {
  if(child>0){kill(-child,SIGKILL);kill(child,SIGKILL);waitpid(child,NULL,0);}
  if(log_fd>=0)close(log_fd);
  if(directory[0]){const char *names[]={"tenant.mjs","entry.mjs","worker.capnp","event.sock","safe.mjs","capability.mjs"};char path[1024];for(size_t i=0;i<6;i++){snprintf(path,sizeof(path),"%s/%s",directory,names[i]);unlink(path);}rmdir(directory);}
  if(code)fputs("Worker invocation rejected\n",stderr);
  exit(code);
}
static void interrupted(int sig){(void)sig;finish(1);}
static void exact_read(int fd,void *out,size_t n){char *p=out;while(n){ssize_t got=read(fd,p,n);if(got<=0)finish(1);p+=got;n-=(size_t)got;}}
static void exact_write(int fd,const void *in,size_t n){const char *p=in;while(n){ssize_t got=write(fd,p,n);if(got<=0)finish(1);p+=got;n-=(size_t)got;}}
static void write_file(const char *name,const char *data,size_t n){char path[1024];snprintf(path,sizeof(path),"%s/%s",directory,name);int fd=open(path,O_WRONLY|O_CREAT|O_EXCL,0600);if(fd<0)finish(1);exact_write(fd,data,n);close(fd);}
static void copy_asset(const char *assets,const char *name){char path[1024],buffer[32768];snprintf(path,sizeof(path),"%s/%s",assets,name);int fd=open(path,O_RDONLY);if(fd<0)finish(1);ssize_t n=read(fd,buffer,sizeof(buffer));char extra;ssize_t more=read(fd,&extra,1);close(fd);if(n<=0||more!=0)finish(1);write_file(name,buffer,(size_t)n);}
static void drain_logs(void){char b[4096];ssize_t n;while((n=read(log_fd,b,sizeof(b)))>0){
#ifdef BRIDGE_DEBUG
write(STDERR_FILENO,b,(size_t)n);
#endif
log_bytes+=(size_t)n;if(log_bytes>32768)finish(1);}}
static size_t response(const char *method,const char *path,const char *body,size_t body_size,long timeout,char *out,size_t capacity){
  int fd=socket(AF_UNIX,SOCK_STREAM,0);if(fd<0)finish(1);
  struct sockaddr_un address;memset(&address,0,sizeof(address));address.sun_family=AF_UNIX;if(strlen(socket_path)>=sizeof(address.sun_path))finish(1);strcpy(address.sun_path,socket_path);
  if(connect(fd,(struct sockaddr*)&address,sizeof(address))!=0)finish(1);
  char header[512];int n=snprintf(header,sizeof(header),"%s %s HTTP/1.1\r\nHost: event.local\r\nContent-Type: application/json\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n",method,path,body_size);
  exact_write(fd,header,(size_t)n);if(body_size)exact_write(fd,body,body_size);
  size_t used=0;long long deadline=millis()+timeout;
  for(;;){long long remaining=deadline-millis();if(remaining<=0)finish(1);struct pollfd fds[2]={{fd,POLLIN,0},{log_fd,POLLIN,0}};int ready=poll(fds,2,(int)remaining);if(ready<0&&errno==EINTR)continue;if(ready<=0)finish(1);if(fds[1].revents&POLLIN)drain_logs();if(fds[0].revents&(POLLIN|POLLHUP)){ssize_t got=read(fd,out+used,capacity-used);if(got<0)finish(1);if(got==0)break;used+=(size_t)got;if(used==capacity)finish(1);out[used]=0;char *headers=strstr(out,"\r\n\r\n");if(headers){size_t offset=(size_t)(headers+4-out);char *line=strstr(out,"\r\n");long content=-1;while(line&&line<headers){line+=2;if(strncasecmp(line,"Content-Length:",15)==0){char *end;long value=strtol(line+15,&end,10);if(value<0||value>12000||content>=0||end[0]!='\r'||end[1]!='\n')finish(1);content=value;}if(strncasecmp(line,"Transfer-Encoding:",18)==0)finish(1);line=strstr(line,"\r\n");}if(content>=0&&used>=offset+(size_t)content){if(used!=offset+(size_t)content)finish(1);break;}}}}
  close(fd);out[used]=0;char *split=strstr(out,"\r\n\r\n");if(!split||strncmp(out,"HTTP/1.1 200 ",13)!=0)finish(1);
  // The trusted adapter Response.json/string emits Content-Length, not an
  // arbitrary streaming body. Never accept ambiguous framing or chunking.
  if(strstr(out,"Transfer-Encoding:")||strstr(out,"transfer-encoding:"))finish(1);
  size_t start=(size_t)(split+4-out),length=used-start;memmove(out,out+start,length);out[length]=0;return length;
}
int main(int argc,char **argv){
  if(argc!=6)finish(1);
  if(strlen(argv[5])!=64){finish(1);}
  for(size_t i=0;i<64;i++){if(!((argv[5][i]>='0'&&argv[5][i]<='9')||(argv[5][i]>='a'&&argv[5][i]<='f'))){finish(1);}}
  signal(SIGTERM,interrupted);signal(SIGINT,interrupted);signal(SIGPIPE,SIG_IGN);umask(0077);
  struct rlimit cpu={3,4};if(setrlimit(RLIMIT_CPU,&cpu)!=0)finish(1);
  struct rlimit files={8388608,8388608};if(setrlimit(RLIMIT_FSIZE,&files)!=0)finish(1);
  uint32_t net;exact_read(STDIN_FILENO,&net,4);size_t source_size=ntohl(net);if(!source_size||source_size>32000)finish(1);char source[32000];exact_read(STDIN_FILENO,source,source_size);
  exact_read(STDIN_FILENO,&net,4);size_t body_size=ntohl(net);if(body_size>32000)finish(1);char body[32000];exact_read(STDIN_FILENO,body,body_size);char extra;if(read(STDIN_FILENO,&extra,1)!=0)finish(1);
  if(snprintf(directory,sizeof(directory),"%s/event-XXXXXX",argv[3])>=(int)sizeof(directory)||!mkdtemp(directory))finish(1);
  write_file("tenant.mjs",source,source_size);copy_asset(argv[2],"entry.mjs");copy_asset(argv[2],"worker.capnp");copy_asset(argv[2],"safe.mjs");copy_asset(argv[2],"capability.mjs");
  {char path[1024],text[32768];snprintf(path,sizeof(path),"%s/worker.capnp",directory);int fd=open(path,O_RDWR);if(fd<0)finish(1);ssize_t count=read(fd,text,sizeof(text)-1);if(count<0)finish(1);text[count]=0;char *marker=strstr(text,"@scope@");if(!marker)finish(1);char configured[32832];size_t prefix=(size_t)(marker-text);memcpy(configured,text,prefix);memcpy(configured+prefix,argv[5],64);size_t suffix=(size_t)count-prefix-7;memcpy(configured+prefix+64,marker+7,suffix);if(lseek(fd,0,SEEK_SET)<0)finish(1);exact_write(fd,configured,prefix+64+suffix);if(ftruncate(fd,(off_t)(prefix+64+suffix)))finish(1);close(fd);}

  int listener=socket(AF_UNIX,SOCK_STREAM,0),logs[2];if(listener<0||pipe(logs)!=0)finish(1);
  struct sockaddr_un address;memset(&address,0,sizeof(address));address.sun_family=AF_UNIX;if(snprintf(socket_path,sizeof(socket_path),"%s/event.sock",directory)>=(int)sizeof(socket_path))finish(1);if(strlen(socket_path)>=sizeof(address.sun_path))finish(1);strcpy(address.sun_path,socket_path);
  if(bind(listener,(struct sockaddr*)&address,sizeof(address))||listen(listener,4))finish(1);
  child=fork();if(child<0)finish(1);
  if(child==0){setpgid(0,0);int socket_copy=fcntl(listener,F_DUPFD,10);if(socket_copy<0)_exit(1);dup2(logs[1],STDOUT_FILENO);dup2(logs[1],STDERR_FILENO);dup2(socket_copy,3);close(socket_copy);close(logs[0]);if(listener>3)close(listener);if(logs[1]>3)close(logs[1]);if(chdir(directory)!=0)_exit(1);char data_arg[1024];if(snprintf(data_arg,sizeof(data_arg),"data=%s",argv[4])>=(int)sizeof(data_arg))_exit(1);execl(argv[1],argv[1],"serve","worker.capnp","--experimental","--socket-fd","event=3","--directory-path",data_arg,(char*)NULL);_exit(1);}
  setpgid(child,child);close(listener);close(logs[1]);log_fd=logs[0];fcntl(log_fd,F_SETFL,O_NONBLOCK);
  char output[16384];response("GET","/__ready",NULL,0,3000,output,sizeof(output)-1);if(strcmp(output,"\"native-do-v2\"")!=0)finish(1);
  size_t size=response("POST","/event",body,body_size,150,output,sizeof(output)-1);if(size>12000)finish(1);exact_write(STDOUT_FILENO,output,size);finish(0);
}
